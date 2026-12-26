import { Router } from "express";
import { pool } from "../../config/db.js";

const router = Router();

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_BATCHES = new Set(["i", "ii", "iii"]);
const ALLOWED_MEDIA = new Set(["english", "hindi"]);
const ALLOWED_STATUSES = new Set(["active", "close", "complete"]);

function hasOwn(obj, key) {
  return (
    obj !== null &&
    obj !== undefined &&
    Object.prototype.hasOwnProperty.call(obj, key) &&
    obj[key] !== undefined
  );
}

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parsePositiveInt(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseTimestamp(value) {
  if (value === undefined) return { valid: true, value: undefined };
  if (value === null) return { valid: true, value: null };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { valid: false, value: null };
  return { valid: true, value: date.toISOString() };
}

function normalizeArraySection(raw) {
  if (raw === undefined || raw === null) return [];
  return Array.isArray(raw) ? raw : [raw];
}

// Upsert contact records and link them to studentId in public.student_contact
async function attachContactsToStudent(client, studentId, contactNumbers) {
  for (const phoneNumber of contactNumbers) {
    const existingContact = await client.query(
      `
      SELECT id
      FROM public.contacts
      WHERE contact = $1
        AND deleted_at IS NULL
      ORDER BY created_at ASC
      LIMIT 1;
      `,
      [phoneNumber],
    );

    let contactId = existingContact.rows[0]?.id;
    if (!contactId) {
      const insertedContact = await client.query(
        `
        INSERT INTO public.contacts (contact)
        VALUES ($1)
        RETURNING id;
        `,
        [phoneNumber],
      );
      contactId = insertedContact.rows[0].id;
    }

    await client.query(
      `
      INSERT INTO public.student_contact (student_id, contact_id, deleted_at)
      VALUES ($1::uuid, $2::uuid, NULL)
      ON CONFLICT (student_id, contact_id) DO UPDATE
        SET deleted_at = NULL;
      `,
      [studentId, contactId],
    );
  }
}

async function fetchEnrollmentDetails(client, studentId, academicYearId) {
  const enrollmentRes = await client.query(
    `
    SELECT
      s.id AS student_id,
      s.name,
      s.father_name,
      s.created_at,
      COALESCE(
        ARRAY_AGG(DISTINCT c.contact) FILTER (WHERE c.contact IS NOT NULL),
        '{}'
      ) AS contacts,
      say.id AS student_academic_year_id,
      say.academic_year_id,
      ay.year AS academic_year,
      say.status,
      say.last_updated
    FROM public.students s
    INNER JOIN public.students_in_academic_year say
      ON say.student_id = s.id
     AND say.deleted_at IS NULL
    LEFT JOIN public.academic_year ay
      ON ay.id = say.academic_year_id
     AND ay.deleted_at IS NULL
    LEFT JOIN public.student_contact sc
      ON sc.student_id = s.id
     AND sc.deleted_at IS NULL
    LEFT JOIN public.contacts c
      ON c.id = sc.contact_id
     AND c.deleted_at IS NULL
    WHERE s.id = $1
      AND s.deleted_at IS NULL
      AND say.academic_year_id = $2
    GROUP BY
      s.id,
      s.name,
      s.father_name,
      s.created_at,
      say.id,
      say.academic_year_id,
      ay.year,
      say.status,
      say.last_updated;
    `,
    [studentId, academicYearId],
  );

  const enrollment = enrollmentRes.rows[0];
  const sayId = enrollment.student_academic_year_id;

  const [passedRes, studiesRes] = await Promise.all([
    client.query(
      `
      SELECT
        p.id AS passed_id,
        p.class_id,
        cl.name AS class_name,
        p.batch,
        p.medium,
        p.doa,
        p.doc,
        p.note
      FROM public.passed p
      LEFT JOIN public.classes cl
        ON cl.id = p.class_id
       AND cl.deleted_at IS NULL
      WHERE p.student_academic_year_id = $1
        AND p.deleted_at IS NULL
      ORDER BY cl.name ASC NULLS LAST;
      `,
      [sayId],
    ),
    client.query(
      `
      SELECT
        st.id AS studies_id,
        st.subject_id,
        sub.name AS subject_name,
        sub.about AS subject_about,
        st.medium,
        st.amount_decided,
        st.status,
        st.last_updated
      FROM public.studies st
      LEFT JOIN public.subjects sub
        ON sub.id = st.subject_id
       AND sub.deleted_at IS NULL
      WHERE st.student_academic_year_id = $1
        AND st.deleted_at IS NULL
      ORDER BY sub.name ASC NULLS LAST;
      `,
      [sayId],
    ),
  ]);

  return {
    student: {
      id: enrollment.student_id,
      name: enrollment.name,
      father_name: enrollment.father_name,
      created_at: enrollment.created_at,
      contacts: enrollment.contacts,
    },
    academic_year: {
      student_academic_year_id: enrollment.student_academic_year_id,
      academic_year_id: enrollment.academic_year_id,
      year: enrollment.academic_year,
      status: enrollment.status,
      last_updated: enrollment.last_updated,
    },
    passed: passedRes.rows,
    studies: studiesRes.rows,
  };
}

// POST /admin/enrollment — Create new student + academic year enrollment + passed + studies (batch inserts)
router.post("/", async (req, res) => {
  const body = req.body ?? {};
  const studentSection = body.student ?? {};
  const passedItems = normalizeArraySection(body.passed);
  const studiesItems = normalizeArraySection(body.studies);

  // --- Section 1: Student Details & Academic Year Validation ---
  const name = cleanText(studentSection.name);
  const fatherName = cleanText(
    studentSection.father_name ?? studentSection.fathername,
  );
  const academicYearId = parsePositiveInt(studentSection.academic_year_id);
  const status = cleanText(studentSection.status)?.toLowerCase() ?? "active";
  const lastUpdatedParsed = parseTimestamp(studentSection.last_updated);

  if (!name) {
    return res.status(400).json({ error: "student.name is required" });
  }
  if (!academicYearId) {
    return res.status(400).json({
      error: "Valid positive integer student.academic_year_id is required",
    });
  }
  if (!ALLOWED_STATUSES.has(status)) {
    return res.status(400).json({
      error: "Invalid student.status. Allowed values: active, close, complete",
    });
  }
  if (!lastUpdatedParsed.valid) {
    return res.status(400).json({
      error: "student.last_updated must be a valid ISO timestamp",
    });
  }
  if (
    hasOwn(studentSection, "contacts") &&
    !Array.isArray(studentSection.contacts)
  ) {
    return res.status(400).json({
      error: "student.contacts must be an array of contact strings",
    });
  }

  // --- Section 2: Passed Validation ---
  const validatedPassed = [];
  for (const item of passedItems) {
    if (!item || typeof item !== "object") {
      return res
        .status(400)
        .json({ error: "Each item in passed must be an object" });
    }
    const classId = cleanText(item.class_id);
    const note = cleanText(item.note);
    const batch = cleanText(item.batch)?.toLowerCase() ?? null;
    const medium = cleanText(item.medium)?.toLowerCase() ?? null;
    const doaParsed = parseTimestamp(item.doa);
    const docParsed = parseTimestamp(item.doc);

    if (!classId || !UUID_REGEX.test(classId)) {
      return res.status(400).json({
        error: "Each passed item requires a valid class_id UUID",
      });
    }
    if (batch && !ALLOWED_BATCHES.has(batch)) {
      return res.status(400).json({
        error: `Invalid passed.batch "${item.batch}". Allowed values: i, ii, iii`,
      });
    }
    if (medium && !ALLOWED_MEDIA.has(medium)) {
      return res.status(400).json({
        error: `Invalid passed.medium "${item.medium}". Allowed values: english, hindi`,
      });
    }
    if (!doaParsed.valid || !docParsed.valid) {
      return res.status(400).json({
        error: "passed.doa and passed.doc must be valid ISO timestamps or null",
      });
    }

    validatedPassed.push({
      classId,
      note,
      doa: doaParsed.value,
      doc: docParsed.value,
      batch,
      medium,
    });
  }

  // --- Section 3: Studies Validation ---
  const validatedStudies = [];
  for (const item of studiesItems) {
    if (!item || typeof item !== "object") {
      return res
        .status(400)
        .json({ error: "Each item in studies must be an object" });
    }
    const subjectId = cleanText(item.subject_id);
    const medium = cleanText(item.medium)?.toLowerCase();
    const subStatus = cleanText(item.status)?.toLowerCase() ?? "active";
    const subLastUpdatedParsed = parseTimestamp(item.last_updated);
    const hasAmount =
      hasOwn(item, "amount_decided") && item.amount_decided !== null;
    const amountDecided = hasAmount ? Number(item.amount_decided) : null;

    if (!subjectId || !UUID_REGEX.test(subjectId)) {
      return res.status(400).json({
        error: "Each studies item requires a valid subject_id UUID",
      });
    }
    if (!medium || !ALLOWED_MEDIA.has(medium)) {
      return res.status(400).json({
        error: 'Each studies item requires medium ("english" or "hindi")',
      });
    }
    if (!ALLOWED_STATUSES.has(subStatus)) {
      return res.status(400).json({
        error: `Invalid studies.status "${item.status}". Allowed values: active, close, complete`,
      });
    }
    if (!subLastUpdatedParsed.valid) {
      return res.status(400).json({
        error: "studies.last_updated must be a valid ISO timestamp",
      });
    }
    if (hasAmount && (!Number.isFinite(amountDecided) || amountDecided < 0)) {
      return res.status(400).json({
        error: "studies.amount_decided must be a non-negative number",
      });
    }

    validatedStudies.push({
      subjectId,
      medium,
      lastUpdated: subLastUpdatedParsed.value,
      status: subStatus,
      amountDecided,
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Confirm target academic year exists and is active
    const ayRes = await client.query(
      `
        SELECT id
        FROM public.academic_year
        WHERE id = $1
          AND deleted_at IS NULL;
        `,
      [academicYearId],
    );

    if (ayRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: `Active academic_year ${academicYearId} not found`,
      });
    }

    // --- Section 1: Create Student, Contacts (via student_contact) & Academic Year Enrollment ---
    const studentInsertRes = await client.query(
      `
        INSERT INTO public.students (name, father_name)
        VALUES ($1, $2)
        RETURNING id;
        `,
      [name, fatherName],
    );
    const studentId = studentInsertRes.rows[0].id;

    const cleanedContacts = Array.isArray(studentSection.contacts)
      ? [
          ...new Set(
            studentSection.contacts.map((c) => cleanText(c)).filter(Boolean),
          ),
        ]
      : [];

    if (cleanedContacts.length > 0) {
      await attachContactsToStudent(client, studentId, cleanedContacts);
    }

    const sayInsertRes = await client.query(
      `
        INSERT INTO public.students_in_academic_year (
          student_id,
          academic_year_id,
          status,
          last_updated
        )
        VALUES (
          $1,
          $2,
          $3::public.status_type,
          COALESCE($4::timestamptz, NOW())
        )
        RETURNING id;
        `,
      [studentId, academicYearId, status, lastUpdatedParsed.value ?? null],
    );
    const sayId = sayInsertRes.rows[0].id;

    // --- Section 2: Multi-row INSERT into public.passed ---
    if (validatedPassed.length > 0) {
      const passedValues = [];
      const passedPlaceholders = validatedPassed.map((p, idx) => {
        passedValues.push(
          sayId,
          p.classId,
          p.note,
          p.doa ?? null,
          p.doc ?? null,
          p.batch,
          p.medium,
        );
        const b = idx * 7;
        return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}::timestamptz, $${b + 5}::timestamptz, $${b + 6}::public.batch_type, $${b + 7}::public.medium_type)`;
      });

      await client.query(
        `
          INSERT INTO public.passed (
            student_academic_year_id,
            class_id,
            note,
            doa,
            doc,
            batch,
            medium
          )
          VALUES ${passedPlaceholders.join(", ")};
          `,
        passedValues,
      );
    }

    // --- Section 3: Resolve default fees in one query + multi-row INSERT into public.studies ---
    if (validatedStudies.length > 0) {
      const needsFeeLookup = validatedStudies.some(
        (st) => st.amountDecided === null,
      );
      const feeMap = new Map();

      if (needsFeeLookup) {
        const subjectIds = validatedStudies.map((st) => st.subjectId);
        const mediaList = validatedStudies.map((st) => st.medium);

        const feesRes = await client.query(
          `
            SELECT DISTINCT ON (f.subject_id, f.medium)
              f.subject_id,
              f.medium,
              f.amount
            FROM public.fees f
            INNER JOIN UNNEST($1::uuid[], $2::public.medium_type[]) AS req(subject_id, medium)
              ON f.subject_id = req.subject_id
            AND f.medium = req.medium
            WHERE f.academic_year_id = $3
              AND f.deleted_at IS NULL
            ORDER BY f.subject_id, f.medium, f.id;
            `,
          [subjectIds, mediaList, academicYearId],
        );

        for (const fRow of feesRes.rows) {
          feeMap.set(`${fRow.subject_id}:${fRow.medium}`, Number(fRow.amount));
        }
      }

      const studiesValues = [];
      const studiesPlaceholders = validatedStudies.map((st, idx) => {
        const finalAmount =
          st.amountDecided !== null
            ? st.amountDecided
            : (feeMap.get(`${st.subjectId}:${st.medium}`) ?? 0);

        studiesValues.push(
          sayId,
          st.subjectId,
          st.medium,
          st.lastUpdated ?? null,
          st.status,
          finalAmount,
        );
        const b = idx * 6;
        return `($${b + 1}, $${b + 2}, $${b + 3}::public.medium_type, COALESCE($${b + 4}::timestamptz, NOW()), $${b + 5}::public.status_type, $${b + 6})`;
      });

      await client.query(
        `
          INSERT INTO public.studies (
            student_academic_year_id,
            subject_id,
            medium,
            last_updated,
            status,
            amount_decided
          )
          VALUES ${studiesPlaceholders.join(", ")};
          `,
        studiesValues,
      );
    }

    const createdEnrollment = await fetchEnrollmentDetails(
      client,
      studentId,
      academicYearId,
    );
    await client.query("COMMIT");

    return res.status(201).json(createdEnrollment);
  } catch (err) {
    await client.query("ROLLBACK");
    return res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// POST /admin/enrollment/:student_id — Enroll existing student into a new academic year (passed + studies)
router.post("/:student_id", async (req, res) => {
  const { student_id } = req.params;
  if (!UUID_REGEX.test(student_id)) {
    return res.status(400).json({ error: "student_id must be a valid UUID" });
  }

  const body = req.body ?? {};
  const metaSource =
    body.student && typeof body.student === "object" ? body.student : body;

  const academicYearId = parsePositiveInt(
    metaSource.academic_year_id ?? body.academic_year_id,
  );
  const status =
    cleanText(metaSource.status ?? body.status)?.toLowerCase() ?? "active";
  const lastUpdatedParsed = parseTimestamp(
    metaSource.last_updated ?? body.last_updated,
  );

  const passedItems = normalizeArraySection(body.passed);
  const studiesItems = normalizeArraySection(body.studies);

  if (!academicYearId) {
    return res.status(400).json({
      error: "Valid positive integer academic_year_id is required",
    });
  }
  if (!ALLOWED_STATUSES.has(status)) {
    return res.status(400).json({
      error: "Invalid status. Allowed values: active, close, complete",
    });
  }
  if (!lastUpdatedParsed.valid) {
    return res.status(400).json({
      error: "last_updated must be a valid ISO timestamp",
    });
  }

  // --- Validate Passed Items ---
  const validatedPassed = [];
  for (const item of passedItems) {
    if (!item || typeof item !== "object") {
      return res
        .status(400)
        .json({ error: "Each item in passed must be an object" });
    }
    const classId = cleanText(item.class_id);
    const note = cleanText(item.note);
    const batch = cleanText(item.batch)?.toLowerCase() ?? null;
    const medium = cleanText(item.medium)?.toLowerCase() ?? null;
    const doaParsed = parseTimestamp(item.doa);
    const docParsed = parseTimestamp(item.doc);

    if (!classId || !UUID_REGEX.test(classId)) {
      return res.status(400).json({
        error: "Each passed item requires a valid class_id UUID",
      });
    }
    if (batch && !ALLOWED_BATCHES.has(batch)) {
      return res.status(400).json({
        error: `Invalid passed.batch "${item.batch}". Allowed values: i, ii, iii`,
      });
    }
    if (medium && !ALLOWED_MEDIA.has(medium)) {
      return res.status(400).json({
        error: `Invalid passed.medium "${item.medium}". Allowed values: english, hindi`,
      });
    }
    if (!doaParsed.valid || !docParsed.valid) {
      return res.status(400).json({
        error: "passed.doa and passed.doc must be valid ISO timestamps or null",
      });
    }

    validatedPassed.push({
      classId,
      note,
      doa: doaParsed.value,
      doc: docParsed.value,
      batch,
      medium,
    });
  }

  // --- Validate Studies Items ---
  const validatedStudies = [];
  for (const item of studiesItems) {
    if (!item || typeof item !== "object") {
      return res
        .status(400)
        .json({ error: "Each item in studies must be an object" });
    }
    const subjectId = cleanText(item.subject_id);
    const medium = cleanText(item.medium)?.toLowerCase();
    const subStatus = cleanText(item.status)?.toLowerCase() ?? "active";
    const subLastUpdatedParsed = parseTimestamp(item.last_updated);
    const hasAmount =
      hasOwn(item, "amount_decided") && item.amount_decided !== null;
    const amountDecided = hasAmount ? Number(item.amount_decided) : null;

    if (!subjectId || !UUID_REGEX.test(subjectId)) {
      return res.status(400).json({
        error: "Each studies item requires a valid subject_id UUID",
      });
    }
    if (!medium || !ALLOWED_MEDIA.has(medium)) {
      return res.status(400).json({
        error: 'Each studies item requires medium ("english" or "hindi")',
      });
    }
    if (!ALLOWED_STATUSES.has(subStatus)) {
      return res.status(400).json({
        error: `Invalid studies.status "${item.status}". Allowed values: active, close, complete`,
      });
    }
    if (!subLastUpdatedParsed.valid) {
      return res.status(400).json({
        error: "studies.last_updated must be a valid ISO timestamp",
      });
    }
    if (hasAmount && (!Number.isFinite(amountDecided) || amountDecided < 0)) {
      return res.status(400).json({
        error: "studies.amount_decided must be a non-negative number",
      });
    }

    validatedStudies.push({
      subjectId,
      medium,
      lastUpdated: subLastUpdatedParsed.value,
      status: subStatus,
      amountDecided,
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // 1. Verify active student exists
    const studentRes = await client.query(
      `
      SELECT id
      FROM public.students
      WHERE id = $1
        AND deleted_at IS NULL;
      `,
      [student_id],
    );
    if (studentRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Active student not found" });
    }

    // 2. Verify active academic year exists
    const ayRes = await client.query(
      `
      SELECT id
      FROM public.academic_year
      WHERE id = $1
        AND deleted_at IS NULL;
      `,
      [academicYearId],
    );
    if (ayRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: `Active academic_year ${academicYearId} not found`,
      });
    }

    // 3. Ensure student is NOT already enrolled in this academic_year_id
    const dupRes = await client.query(
      `
      SELECT id
      FROM public.students_in_academic_year
      WHERE student_id = $1
        AND academic_year_id = $2
        AND deleted_at IS NULL;
      `,
      [student_id, academicYearId],
    );
    if (dupRes.rows.length > 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: `Student is already enrolled in academic_year_id ${academicYearId}. Use PATCH /api/enrollment/${student_id}/${academicYearId} instead.`,
      });
    }

    // 4. Create new students_in_academic_year row for the new academic year
    const sayInsertRes = await client.query(
      `
      INSERT INTO public.students_in_academic_year (
        student_id,
        academic_year_id,
        status,
        last_updated
      )
      VALUES (
        $1,
        $2,
        $3::public.status_type,
        COALESCE($4::timestamptz, NOW())
      )
      RETURNING id;
      `,
      [student_id, academicYearId, status, lastUpdatedParsed.value ?? null],
    );
    const sayId = sayInsertRes.rows[0].id;

    // 5. Multi-row INSERT into public.passed
    if (validatedPassed.length > 0) {
      const passedValues = [];
      const passedPlaceholders = validatedPassed.map((p, idx) => {
        passedValues.push(
          sayId,
          p.classId,
          p.note,
          p.doa ?? null,
          p.doc ?? null,
          p.batch,
          p.medium,
        );
        const b = idx * 7;
        return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}::timestamptz, $${b + 5}::timestamptz, $${b + 6}::public.batch_type, $${b + 7}::public.medium_type)`;
      });

      await client.query(
        `
        INSERT INTO public.passed (
          student_academic_year_id,
          class_id,
          note,
          doa,
          doc,
          batch,
          medium
        )
        VALUES ${passedPlaceholders.join(", ")};
        `,
        passedValues,
      );
    }

    // 6. Resolve default fees in one query + multi-row INSERT into public.studies
    if (validatedStudies.length > 0) {
      const needsFeeLookup = validatedStudies.some(
        (st) => st.amountDecided === null,
      );
      const feeMap = new Map();

      if (needsFeeLookup) {
        const subjectIds = validatedStudies.map((st) => st.subjectId);
        const mediaList = validatedStudies.map((st) => st.medium);

        const feesRes = await client.query(
          `
          SELECT DISTINCT ON (f.subject_id, f.medium)
            f.subject_id,
            f.medium,
            f.amount
          FROM public.fees f
          INNER JOIN UNNEST($1::uuid[], $2::public.medium_type[]) AS req(subject_id, medium)
            ON f.subject_id = req.subject_id
           AND f.medium = req.medium
          WHERE f.academic_year_id = $3
            AND f.deleted_at IS NULL
          ORDER BY f.subject_id, f.medium, f.id;
          `,
          [subjectIds, mediaList, academicYearId],
        );

        for (const fRow of feesRes.rows) {
          feeMap.set(`${fRow.subject_id}:${fRow.medium}`, Number(fRow.amount));
        }
      }

      const studiesValues = [];
      const studiesPlaceholders = validatedStudies.map((st, idx) => {
        const finalAmount =
          st.amountDecided !== null
            ? st.amountDecided
            : (feeMap.get(`${st.subjectId}:${st.medium}`) ?? 0);

        studiesValues.push(
          sayId,
          st.subjectId,
          st.medium,
          st.lastUpdated ?? null,
          st.status,
          finalAmount,
        );
        const b = idx * 6;
        return `($${b + 1}, $${b + 2}, $${b + 3}::public.medium_type, COALESCE($${b + 4}::timestamptz, NOW()), $${b + 5}::public.status_type, $${b + 6})`;
      });

      await client.query(
        `
        INSERT INTO public.studies (
          student_academic_year_id,
          subject_id,
          medium,
          last_updated,
          status,
          amount_decided
        )
        VALUES ${studiesPlaceholders.join(", ")};
        `,
        studiesValues,
      );
    }

    const createdEnrollment = await fetchEnrollmentDetails(
      client,
      student_id,
      academicYearId,
    );
    await client.query("COMMIT");

    return res.status(201).json(createdEnrollment);
  } catch (err) {
    await client.query("ROLLBACK");
    return res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// PATCH /admin/enrollment/:student_id/:academic_year_id — Update student, passed, and studies in 3 sections
router.patch("/:student_id/:academic_year_id", async (req, res) => {
  const { student_id } = req.params;
  if (!UUID_REGEX.test(student_id)) {
    return res.status(400).json({ error: "student_id must be a valid UUID" });
  }

  const academicYearId = parsePositiveInt(req.params.academic_year_id);
  if (!academicYearId) {
    return res.status(400).json({
      error: "Valid positive integer academic_year_id is required",
    });
  }

  const body = req.body ?? {};
  const studentSection = body.student ?? {};
  const passedItems = hasOwn(body, "passed")
    ? normalizeArraySection(body.passed)
    : [];
  const studiesItems = hasOwn(body, "studies")
    ? normalizeArraySection(body.studies)
    : [];

  if (
    body.student !== undefined &&
    (typeof body.student !== "object" ||
      body.student === null ||
      Array.isArray(body.student))
  ) {
    return res.status(400).json({ error: "student section must be an object" });
  }

  // --- Section 1: Student Details, Contacts & Enrollment Validation ---
  const hasName = hasOwn(studentSection, "name");
  const hasFatherName =
    hasOwn(studentSection, "father_name") ||
    hasOwn(studentSection, "fathername");
  const hasContacts = hasOwn(studentSection, "contacts");
  const hasStatus = hasOwn(studentSection, "status");
  const hasLastUpdated = hasOwn(studentSection, "last_updated");

  const name = hasName ? cleanText(studentSection.name) : undefined;
  const fatherName = hasOwn(studentSection, "father_name")
    ? cleanText(studentSection.father_name)
    : hasOwn(studentSection, "fathername")
      ? cleanText(studentSection.fathername)
      : undefined;
  const status = hasStatus
    ? cleanText(studentSection.status)?.toLowerCase()
    : undefined;
  const lastUpdatedParsed = hasLastUpdated
    ? parseTimestamp(studentSection.last_updated)
    : { valid: true, value: undefined };

  if (hasName && !name) {
    return res.status(400).json({ error: "student.name cannot be empty" });
  }
  if (hasContacts && !Array.isArray(studentSection.contacts)) {
    return res
      .status(400)
      .json({ error: "student.contacts must be an array of contact strings" });
  }
  if (hasStatus && (!status || !ALLOWED_STATUSES.has(status))) {
    return res.status(400).json({
      error: "Invalid student.status. Allowed values: active, close, complete",
    });
  }
  if (!lastUpdatedParsed.valid || lastUpdatedParsed.value === null) {
    return res.status(400).json({
      error: "student.last_updated must be a valid ISO timestamp",
    });
  }

  // --- Section 2: Passed Validation ---
  const validatedPassed = [];
  for (const item of passedItems) {
    if (!item || typeof item !== "object") {
      return res
        .status(400)
        .json({ error: "Each item in passed must be an object" });
    }

    const passedId = cleanText(item.passed_id ?? item.id);
    const classId = cleanText(item.class_id);

    if (!passedId && !classId) {
      return res.status(400).json({
        error: "Each passed item requires passed_id or class_id",
      });
    }
    if (passedId && !UUID_REGEX.test(passedId)) {
      return res
        .status(400)
        .json({ error: `Invalid passed_id UUID: ${passedId}` });
    }
    if (classId && !UUID_REGEX.test(classId)) {
      return res
        .status(400)
        .json({ error: `Invalid class_id UUID: ${classId}` });
    }

    const itemHasClass = hasOwn(item, "class_id");
    const itemHasNote = hasOwn(item, "note");
    const itemHasDoa = hasOwn(item, "doa");
    const itemHasDoc = hasOwn(item, "doc");
    const itemHasBatch = hasOwn(item, "batch");
    const itemHasMedium = hasOwn(item, "medium");

    const batch = itemHasBatch
      ? (cleanText(item.batch)?.toLowerCase() ?? null)
      : undefined;
    const medium = itemHasMedium
      ? (cleanText(item.medium)?.toLowerCase() ?? null)
      : undefined;
    const doaParsed = itemHasDoa
      ? parseTimestamp(item.doa)
      : { valid: true, value: undefined };
    const docParsed = itemHasDoc
      ? parseTimestamp(item.doc)
      : { valid: true, value: undefined };

    if (batch && !ALLOWED_BATCHES.has(batch)) {
      return res.status(400).json({
        error: `Invalid passed.batch "${item.batch}". Allowed values: i, ii, iii`,
      });
    }
    if (medium && !ALLOWED_MEDIA.has(medium)) {
      return res.status(400).json({
        error: `Invalid passed.medium "${item.medium}". Allowed values: english, hindi`,
      });
    }
    if (!doaParsed.valid || !docParsed.valid) {
      return res.status(400).json({
        error: "passed.doa and passed.doc must be valid ISO timestamps or null",
      });
    }

    validatedPassed.push({
      passedId,
      classId,
      hasClass: itemHasClass,
      hasNote: itemHasNote,
      note: itemHasNote ? cleanText(item.note) : undefined,
      hasDoa: itemHasDoa,
      doa: doaParsed.value,
      hasDoc: itemHasDoc,
      doc: docParsed.value,
      hasBatch: itemHasBatch,
      batch,
      hasMedium: itemHasMedium,
      medium,
    });
  }

  // --- Section 3: Studies Validation ---
  const validatedStudies = [];
  for (const item of studiesItems) {
    if (!item || typeof item !== "object") {
      return res
        .status(400)
        .json({ error: "Each item in studies must be an object" });
    }

    const studiesId = cleanText(item.studies_id ?? item.id);
    const subjectId = cleanText(item.subject_id);

    if (!studiesId && !subjectId) {
      return res.status(400).json({
        error: "Each studies item requires studies_id or subject_id",
      });
    }
    if (studiesId && !UUID_REGEX.test(studiesId)) {
      return res
        .status(400)
        .json({ error: `Invalid studies_id UUID: ${studiesId}` });
    }
    if (subjectId && !UUID_REGEX.test(subjectId)) {
      return res
        .status(400)
        .json({ error: `Invalid subject_id UUID: ${subjectId}` });
    }

    const itemHasSubject = hasOwn(item, "subject_id");
    const itemHasMedium = hasOwn(item, "medium");
    const itemHasLastUpdated = hasOwn(item, "last_updated");
    const itemHasStatus = hasOwn(item, "status");
    const itemHasAmount = hasOwn(item, "amount_decided");

    const medium = itemHasMedium
      ? cleanText(item.medium)?.toLowerCase()
      : undefined;
    const subStatus = itemHasStatus
      ? cleanText(item.status)?.toLowerCase()
      : undefined;
    const subLastUpdatedParsed = itemHasLastUpdated
      ? parseTimestamp(item.last_updated)
      : { valid: true, value: undefined };
    const amountDecided =
      itemHasAmount && item.amount_decided !== null
        ? Number(item.amount_decided)
        : undefined;

    if (itemHasMedium && (!medium || !ALLOWED_MEDIA.has(medium))) {
      return res.status(400).json({
        error: `Invalid studies.medium "${item.medium}". Allowed values: english, hindi`,
      });
    }
    if (itemHasStatus && (!subStatus || !ALLOWED_STATUSES.has(subStatus))) {
      return res.status(400).json({
        error: `Invalid studies.status "${item.status}". Allowed values: active, close, complete`,
      });
    }
    if (!subLastUpdatedParsed.valid || subLastUpdatedParsed.value === null) {
      return res.status(400).json({
        error: "studies.last_updated must be a valid ISO timestamp",
      });
    }
    if (
      itemHasAmount &&
      (!Number.isFinite(amountDecided) || amountDecided < 0)
    ) {
      return res.status(400).json({
        error: "studies.amount_decided must be a non-negative number",
      });
    }

    validatedStudies.push({
      studiesId,
      subjectId,
      hasSubject: itemHasSubject,
      hasMedium: itemHasMedium,
      medium,
      hasLastUpdated: itemHasLastUpdated,
      lastUpdated: subLastUpdatedParsed.value,
      hasStatus: itemHasStatus,
      status: subStatus,
      hasAmount: itemHasAmount,
      amountDecided,
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Verify active student and academic year enrollment
    const sayRes = await client.query(
      `
      SELECT say.id AS student_academic_year_id
      FROM public.students s
      INNER JOIN public.students_in_academic_year say
        ON say.student_id = s.id
       AND say.deleted_at IS NULL
      WHERE s.id = $1
        AND s.deleted_at IS NULL
        AND say.academic_year_id = $2;
      `,
      [student_id, academicYearId],
    );

    if (sayRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error:
          "Active student enrollment not found for the specified academic year",
      });
    }

    const sayId = sayRes.rows[0].student_academic_year_id;

    // --- Section 1A: Update public.students ---
    if (hasName || hasFatherName) {
      const sets = [];
      const vals = [];

      if (hasName) {
        vals.push(name);
        sets.push(`name = $${vals.length}`);
      }
      if (hasFatherName) {
        vals.push(fatherName);
        sets.push(`father_name = $${vals.length}`);
      }

      vals.push(student_id);
      await client.query(
        `
        UPDATE public.students
        SET ${sets.join(", ")}
        WHERE id = $${vals.length}
          AND deleted_at IS NULL;
        `,
        vals,
      );
    }

    // --- Section 1B: Replace active student_contact links ---
    if (hasContacts) {
      const cleanedContacts = [
        ...new Set(
          studentSection.contacts.map((c) => cleanText(c)).filter(Boolean),
        ),
      ];

      await client.query(
        `
        UPDATE public.student_contact
        SET deleted_at = NOW()
        WHERE student_id = $1
          AND deleted_at IS NULL;
        `,
        [student_id],
      );

      if (cleanedContacts.length > 0) {
        await attachContactsToStudent(client, student_id, cleanedContacts);
      }
    }

    // --- Section 1C: Update public.students_in_academic_year ---
    if (hasStatus || hasLastUpdated) {
      const sets = [];
      const vals = [];

      if (hasStatus) {
        vals.push(status);
        sets.push(`status = $${vals.length}::public.status_type`);
      }
      if (hasLastUpdated) {
        vals.push(lastUpdatedParsed.value);
        sets.push(`last_updated = $${vals.length}::timestamptz`);
      } else {
        sets.push(`last_updated = NOW()`);
      }

      vals.push(sayId);
      await client.query(
        `
        UPDATE public.students_in_academic_year
        SET ${sets.join(", ")}
        WHERE id = $${vals.length}
          AND deleted_at IS NULL;
        `,
        vals,
      );
    }

    // --- Section 2: Update existing public.passed rows & batch-insert new ones ---
    const passedToInsert = [];

    for (const p of validatedPassed) {
      const existingPassed = p.passedId
        ? await client.query(
            `
            SELECT id
            FROM public.passed
            WHERE id = $1
              AND student_academic_year_id = $2
              AND deleted_at IS NULL;
            `,
            [p.passedId, sayId],
          )
        : await client.query(
            `
            SELECT id
            FROM public.passed
            WHERE student_academic_year_id = $1
              AND class_id = $2
              AND deleted_at IS NULL;
            `,
            [sayId, p.classId],
          );

      if (existingPassed.rows.length > 0) {
        const sets = [];
        const vals = [];

        if (p.hasClass && p.classId) {
          vals.push(p.classId);
          sets.push(`class_id = $${vals.length}`);
        }
        if (p.hasNote) {
          vals.push(p.note);
          sets.push(`note = $${vals.length}`);
        }
        if (p.hasDoa) {
          vals.push(p.doa ?? null);
          sets.push(`doa = $${vals.length}::timestamptz`);
        }
        if (p.hasDoc) {
          vals.push(p.doc ?? null);
          sets.push(`doc = $${vals.length}::timestamptz`);
        }
        if (p.hasBatch) {
          vals.push(p.batch ?? null);
          sets.push(`batch = $${vals.length}::public.batch_type`);
        }
        if (p.hasMedium) {
          vals.push(p.medium ?? null);
          sets.push(`medium = $${vals.length}::public.medium_type`);
        }

        if (sets.length > 0) {
          vals.push(existingPassed.rows[0].id, sayId);
          await client.query(
            `
            UPDATE public.passed
            SET ${sets.join(", ")}
            WHERE id = $${vals.length - 1}
              AND student_academic_year_id = $${vals.length}
              AND deleted_at IS NULL;
            `,
            vals,
          );
        }
      } else if (p.classId) {
        passedToInsert.push(p);
      }
    }

    if (passedToInsert.length > 0) {
      const passedValues = [];
      const passedPlaceholders = passedToInsert.map((p, idx) => {
        passedValues.push(
          sayId,
          p.classId,
          p.note ?? null,
          p.doa ?? null,
          p.doc ?? null,
          p.batch ?? null,
          p.medium ?? null,
        );
        const b = idx * 7;
        return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}::timestamptz, $${b + 5}::timestamptz, $${b + 6}::public.batch_type, $${b + 7}::public.medium_type)`;
      });

      await client.query(
        `
        INSERT INTO public.passed (
          student_academic_year_id,
          class_id,
          note,
          doa,
          doc,
          batch,
          medium
        )
        VALUES ${passedPlaceholders.join(", ")};
        `,
        passedValues,
      );
    }

    // --- Section 3: Update existing public.studies rows & batch-insert new ones ---
    const studiesToInsert = [];

    for (const st of validatedStudies) {
      const existingStudy = st.studiesId
        ? await client.query(
            `
            SELECT id
            FROM public.studies
            WHERE id = $1
              AND student_academic_year_id = $2
              AND deleted_at IS NULL;
            `,
            [st.studiesId, sayId],
          )
        : await client.query(
            `
            SELECT id
            FROM public.studies
            WHERE student_academic_year_id = $1
              AND subject_id = $2
              AND deleted_at IS NULL;
            `,
            [sayId, st.subjectId],
          );

      if (existingStudy.rows.length > 0) {
        const sets = [];
        const vals = [];

        if (st.hasSubject && st.subjectId) {
          vals.push(st.subjectId);
          sets.push(`subject_id = $${vals.length}`);
        }
        if (st.hasMedium && st.medium) {
          vals.push(st.medium);
          sets.push(`medium = $${vals.length}::public.medium_type`);
        }
        if (st.hasStatus && st.status) {
          vals.push(st.status);
          sets.push(`status = $${vals.length}::public.status_type`);
        }
        if (st.hasAmount && st.amountDecided !== undefined) {
          vals.push(st.amountDecided);
          sets.push(`amount_decided = $${vals.length}`);
        }
        if (st.hasLastUpdated) {
          vals.push(st.lastUpdated);
          sets.push(`last_updated = $${vals.length}::timestamptz`);
        } else {
          sets.push(`last_updated = NOW()`);
        }

        vals.push(existingStudy.rows[0].id, sayId);
        await client.query(
          `
          UPDATE public.studies
          SET ${sets.join(", ")}
          WHERE id = $${vals.length - 1}
            AND student_academic_year_id = $${vals.length}
            AND deleted_at IS NULL;
          `,
          vals,
        );
      } else if (st.subjectId && st.medium) {
        studiesToInsert.push(st);
      }
    }

    if (studiesToInsert.length > 0) {
      const needsFeeLookup = studiesToInsert.some(
        (st) => st.amountDecided === undefined || st.amountDecided === null,
      );
      const feeMap = new Map();

      if (needsFeeLookup) {
        const subjectIds = studiesToInsert.map((st) => st.subjectId);
        const mediaList = studiesToInsert.map((st) => st.medium);

        const feesRes = await client.query(
          `
          SELECT DISTINCT ON (f.subject_id, f.medium)
            f.subject_id,
            f.medium,
            f.amount
          FROM public.fees f
          INNER JOIN UNNEST($1::uuid[], $2::public.medium_type[]) AS req(subject_id, medium)
            ON f.subject_id = req.subject_id
           AND f.medium = req.medium
          WHERE f.academic_year_id = $3
            AND f.deleted_at IS NULL
          ORDER BY f.subject_id, f.medium, f.id;
          `,
          [subjectIds, mediaList, academicYearId],
        );

        for (const fRow of feesRes.rows) {
          feeMap.set(`${fRow.subject_id}:${fRow.medium}`, Number(fRow.amount));
        }
      }

      const studiesValues = [];
      const studiesPlaceholders = studiesToInsert.map((st, idx) => {
        const finalAmount =
          st.amountDecided !== undefined && st.amountDecided !== null
            ? st.amountDecided
            : (feeMap.get(`${st.subjectId}:${st.medium}`) ?? 0);

        studiesValues.push(
          sayId,
          st.subjectId,
          st.medium,
          st.lastUpdated ?? null,
          st.status ?? "active",
          finalAmount,
        );
        const b = idx * 6;
        return `($${b + 1}, $${b + 2}, $${b + 3}::public.medium_type, COALESCE($${b + 4}::timestamptz, NOW()), $${b + 5}::public.status_type, $${b + 6})`;
      });

      await client.query(
        `
        INSERT INTO public.studies (
          student_academic_year_id,
          subject_id,
          medium,
          last_updated,
          status,
          amount_decided
        )
        VALUES ${studiesPlaceholders.join(", ")};
        `,
        studiesValues,
      );
    }

    const updatedEnrollment = await fetchEnrollmentDetails(
      client,
      student_id,
      academicYearId,
    );
    await client.query("COMMIT");

    return res.json(updatedEnrollment);
  } catch (err) {
    await client.query("ROLLBACK");
    return res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

export default router;
