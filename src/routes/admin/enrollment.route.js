import { Router } from "express";
import { pool } from "../../config/db.js";
import { isValidUuid } from "../../config/constants.js";

const router = Router();

const STUDENT_CODE_REGEX = /^[0-9]{10}$/;
const ALLOWED_MEDIA = new Set(["english", "hindi"]);
const ALLOWED_STATUSES = new Set(["active", "inactive", "complete"]);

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
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseTimestamp(value) {
  if (value === undefined) return { valid: true, value: undefined };
  if (value === null || value === "") return { valid: true, value: null };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { valid: false, value: null };
  return { valid: true, value: date.toISOString() };
}

function normalizeArraySection(raw) {
  if (raw === undefined || raw === null) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function handlePgError(res, err) {
  if (err?.code === "22P02" || err?.code === "22007") {
    return res.status(400).json({ error: "Invalid input syntax" });
  }
  if (err?.code === "23505") {
    return res.status(409).json({
      error: "Duplicate enrollment or student_id already exists",
    });
  }
  if (err?.code === "23503" || err?.code === "23514") {
    return res.status(400).json({
      error: "Invalid reference or check constraint violation",
    });
  }
  return res.status(500).json({ error: err?.message || "Internal server error" });
}

function validatePassedItems(passedItems, { requireClassId = true } = {}) {
  const validated = [];

  for (const item of passedItems) {
    if (!item || typeof item !== "object") {
      return { error: "Each item in passed must be an object" };
    }

    const classId = cleanText(item.class_id);
    const batchId = cleanText(item.batch_id);
    const note = cleanText(item.note);
    const medium = cleanText(item.medium)?.toLowerCase() ?? null;
    const doaParsed = parseTimestamp(item.doa);
    const docParsed = parseTimestamp(item.doc);

    if (requireClassId && (!classId || !isValidUuid(classId))) {
      return { error: "Each passed item requires a valid class_id UUID" };
    }
    if (!requireClassId && classId && !isValidUuid(classId)) {
      return { error: `Invalid class_id UUID: ${classId}` };
    }
    if (batchId && !isValidUuid(batchId)) {
      return { error: "passed.batch_id must be a valid UUID or null" };
    }
    if (medium && !ALLOWED_MEDIA.has(medium)) {
      return {
        error: `Invalid passed.medium "${item.medium}". Allowed values: english, hindi`,
      };
    }
    if (!doaParsed.valid || !docParsed.valid) {
      return {
        error: "passed.doa and passed.doc must be valid ISO timestamps or null",
      };
    }

    validated.push({
      classId,
      hasBatchId: hasOwn(item, "batch_id"),
      batchId,
      hasNote: hasOwn(item, "note"),
      note,
      hasDoa: hasOwn(item, "doa"),
      doa: doaParsed.value,
      hasDoc: hasOwn(item, "doc"),
      doc: docParsed.value,
      hasMedium: hasOwn(item, "medium"),
      medium,
    });
  }

  return { data: validated };
}

function validateStudiesItems(studiesItems, { requireMedium = true } = {}) {
  const validated = [];

  for (const item of studiesItems) {
    if (!item || typeof item !== "object") {
      return { error: "Each item in studies must be an object" };
    }

    const subjectId = cleanText(item.subject_id);
    const medium = cleanText(item.medium)?.toLowerCase();
    const subStatus = cleanText(item.status)?.toLowerCase();
    const subLastUpdatedParsed = parseTimestamp(item.last_updated);
    const hasAmount =
      hasOwn(item, "amount_decided") &&
      item.amount_decided !== null &&
      item.amount_decided !== "";
    const amountDecided = hasAmount ? Number(item.amount_decided) : null;

    if (!subjectId || !isValidUuid(subjectId)) {
      return { error: "Each studies item requires a valid subject_id UUID" };
    }
    if (requireMedium && (!medium || !ALLOWED_MEDIA.has(medium))) {
      return {
        error: 'Each studies item requires medium ("english" or "hindi")',
      };
    }
    if (!requireMedium && hasOwn(item, "medium") && (!medium || !ALLOWED_MEDIA.has(medium))) {
      return {
        error: `Invalid studies.medium "${item.medium}". Allowed values: english, hindi`,
      };
    }
    if (subStatus && !ALLOWED_STATUSES.has(subStatus)) {
      return {
        error: `Invalid studies.status "${item.status}". Allowed values: active, inactive, complete`,
      };
    }
    if (!subLastUpdatedParsed.valid) {
      return { error: "studies.last_updated must be a valid ISO timestamp" };
    }
    if (hasAmount && (!Number.isFinite(amountDecided) || amountDecided < 0)) {
      return {
        error: "studies.amount_decided must be a non-negative number",
      };
    }

    validated.push({
      subjectId,
      hasMedium: hasOwn(item, "medium"),
      medium: medium ?? null,
      hasLastUpdated: hasOwn(item, "last_updated"),
      lastUpdated: subLastUpdatedParsed.value,
      hasStatus: hasOwn(item, "status"),
      status: subStatus ?? "active",
      hasAmount: hasOwn(item, "amount_decided"),
      amountDecided,
    });
  }

  return { data: validated };
}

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
      [phoneNumber]
    );

    let contactId = existingContact.rows[0]?.id;
    if (!contactId) {
      const insertedContact = await client.query(
        `
        INSERT INTO public.contacts (contact)
        VALUES ($1)
        RETURNING id;
        `,
        [phoneNumber]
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
      [studentId, contactId]
    );
  }
}

async function fetchEnrollmentDetails(client, studentId, academicYearId) {
  const enrollmentRes = await client.query(
    `
    SELECT
      s.id AS student_id,
      s.student_id AS student_code,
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
    WHERE s.id = $1::uuid
      AND s.deleted_at IS NULL
      AND say.academic_year_id = $2::int
    GROUP BY
      s.id,
      s.student_id,
      s.name,
      s.father_name,
      s.created_at,
      say.id,
      say.academic_year_id,
      ay.year,
      say.status,
      say.last_updated;
    `,
    [studentId, academicYearId]
  );

  const enrollment = enrollmentRes.rows[0];
  const sayId = enrollment.student_academic_year_id;

  const [passedRes, studiesRes] = await Promise.all([
    client.query(
      `
      SELECT
        p.student_academic_year_id,
        p.class_id,
        cl.name AS class_name,
        p.batch_id,
        b.name AS batch_name,
        b.start_at AS batch_start_at,
        b.end_at AS batch_end_at,
        p.medium,
        p.doa,
        p.doc,
        p.note
      FROM public.passed p
      LEFT JOIN public.classes cl
        ON cl.id = p.class_id
       AND cl.deleted_at IS NULL
      LEFT JOIN public.batch b
        ON b.id = p.batch_id
       AND b.deleted_at IS NULL
      WHERE p.student_academic_year_id = $1::uuid
        AND p.deleted_at IS NULL
      ORDER BY cl.name ASC NULLS LAST;
      `,
      [sayId]
    ),
    client.query(
      `
      SELECT
        st.student_academic_year_id,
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
      WHERE st.student_academic_year_id = $1::uuid
        AND st.deleted_at IS NULL
      ORDER BY sub.name ASC NULLS LAST;
      `,
      [sayId]
    ),
  ]);

  return {
    student: {
      id: enrollment.student_id,
      student_id: enrollment.student_code,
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

async function resolveFeeMap(client, studiesList, academicYearId) {
  const feeMap = new Map();
  const needsFeeLookup = studiesList.some((st) => st.amountDecided === null);
  if (!needsFeeLookup || studiesList.length === 0) return feeMap;

  const subjectIds = studiesList.map((st) => st.subjectId);
  const mediaList = studiesList.map((st) => st.medium);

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
    WHERE f.academic_year_id = $3::int
      AND f.deleted_at IS NULL
    ORDER BY f.subject_id, f.medium, f.id;
    `,
    [subjectIds, mediaList, academicYearId]
  );

  for (const fRow of feesRes.rows) {
    feeMap.set(`${fRow.subject_id}:${fRow.medium}`, Number(fRow.amount));
  }
  return feeMap;
}

// 1. Fresh enrollment (or reuse existing student if student.id is provided)
async function handleCreateEnrollment(req, res, forcedStudentId = null) {
  const body = req.body ?? {};
  const studentSection =
    body.student && typeof body.student === "object" ? body.student : {};

  const existingStudentId =
    forcedStudentId ??
    cleanText(
      studentSection.id ??
        (forcedStudentId === null && !studentSection.name ? body.student_id : null)
    );

  if (existingStudentId && !isValidUuid(existingStudentId)) {
    return res.status(400).json({ error: "student.id must be a valid UUID" });
  }

  const studentCode = cleanText(
    studentSection.student_id ?? studentSection.admission_no
  );
  const name = cleanText(studentSection.name ?? body.name);
  const fatherName = cleanText(
    studentSection.father_name ?? studentSection.fathername ?? body.father_name
  );
  const academicYearId = parsePositiveInt(
    studentSection.academic_year_id ?? body.academic_year_id
  );
  const status =
    cleanText(studentSection.status ?? body.status)?.toLowerCase() ?? "active";
  const lastUpdatedParsed = parseTimestamp(
    studentSection.last_updated ?? body.last_updated
  );

  if (!existingStudentId) {
    if (!studentCode || !STUDENT_CODE_REGEX.test(studentCode)) {
      return res.status(400).json({
        error: "student.student_id must be a 10-digit number for a new student",
      });
    }
    if (!name) {
      return res.status(400).json({
        error: "student.name is required for a new student",
      });
    }
  }
  if (!academicYearId) {
    return res.status(400).json({
      error: "Valid positive integer academic_year_id is required",
    });
  }
  if (!ALLOWED_STATUSES.has(status)) {
    return res.status(400).json({
      error: "Invalid status. Allowed values: active, inactive, complete",
    });
  }
  if (!lastUpdatedParsed.valid) {
    return res.status(400).json({
      error: "last_updated must be a valid ISO timestamp",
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

  const passedCheck = validatePassedItems(normalizeArraySection(body.passed), {
    requireClassId: true,
  });
  if (passedCheck.error) {
    return res.status(400).json({ error: passedCheck.error });
  }

  const studiesCheck = validateStudiesItems(normalizeArraySection(body.studies), {
    requireMedium: true,
  });
  if (studiesCheck.error) {
    return res.status(400).json({ error: studiesCheck.error });
  }

  const validatedPassed = passedCheck.data;
  const validatedStudies = studiesCheck.data;

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const ayRes = await client.query(
      `
      SELECT id
      FROM public.academic_year
      WHERE id = $1::int
        AND deleted_at IS NULL;
      `,
      [academicYearId]
    );
    if (ayRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: `Active academic_year ${academicYearId} not found`,
      });
    }

    let studentId = existingStudentId;
    let isExistingStudent = false;

    if (studentId) {
      const studentRes = await client.query(
        `
        SELECT id
        FROM public.students
        WHERE id = $1::uuid
          AND deleted_at IS NULL;
        `,
        [studentId]
      );
      if (studentRes.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Active student not found" });
      }
      isExistingStudent = true;

      const dupRes = await client.query(
        `
        SELECT id
        FROM public.students_in_academic_year
        WHERE student_id = $1::uuid
          AND academic_year_id = $2::int
          AND deleted_at IS NULL;
        `,
        [studentId, academicYearId]
      );
      if (dupRes.rows.length > 0) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: `Student is already enrolled in academic_year_id ${academicYearId}`,
        });
      }
    } else {
      const codeDupRes = await client.query(
        `
        SELECT id
        FROM public.students
        WHERE student_id = $1
          AND deleted_at IS NULL;
        `,
        [studentCode]
      );
      if (codeDupRes.rows.length > 0) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: `A student with student_id "${studentCode}" already exists`,
        });
      }

      const studentInsertRes = await client.query(
        `
        INSERT INTO public.students (student_id, name, father_name)
        VALUES ($1, $2, $3)
        RETURNING id;
        `,
        [studentCode, name, fatherName]
      );
      studentId = studentInsertRes.rows[0].id;
    }

    const cleanedContacts = Array.isArray(studentSection.contacts)
      ? [
          ...new Set(
            studentSection.contacts.map((c) => cleanText(c)).filter(Boolean)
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
        $1::uuid,
        $2::int,
        $3::public.status_type,
        COALESCE($4::timestamptz, NOW())
      )
      RETURNING id;
      `,
      [studentId, academicYearId, status, lastUpdatedParsed.value ?? null]
    );
    const sayId = sayInsertRes.rows[0].id;

    if (validatedPassed.length > 0) {
      const passedValues = [];
      const passedPlaceholders = validatedPassed.map((p, idx) => {
        passedValues.push(
          sayId,
          p.classId,
          p.batchId,
          p.note,
          p.doa ?? null,
          p.doc ?? null,
          p.medium
        );
        const b = idx * 7;
        return `($${b + 1}::uuid, $${b + 2}::uuid, $${b + 3}::uuid, $${b + 4}, $${b + 5}::timestamptz, $${b + 6}::timestamptz, $${b + 7}::public.medium_type)`;
      });

      await client.query(
        `
        INSERT INTO public.passed (
          student_academic_year_id,
          class_id,
          batch_id,
          note,
          doa,
          doc,
          medium
        )
        VALUES ${passedPlaceholders.join(", ")};
        `,
        passedValues
      );
    }

    if (validatedStudies.length > 0) {
      const feeMap = await resolveFeeMap(client, validatedStudies, academicYearId);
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
          finalAmount
        );
        const b = idx * 6;
        return `($${b + 1}::uuid, $${b + 2}::uuid, $${b + 3}::public.medium_type, COALESCE($${b + 4}::timestamptz, NOW()), $${b + 5}::public.status_type, $${b + 6})`;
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
        studiesValues
      );
    }

    const createdEnrollment = await fetchEnrollmentDetails(
      client,
      studentId,
      academicYearId
    );
    await client.query("COMMIT");

    return res.status(201).json({
      reused_existing_student: isExistingStudent,
      ...createdEnrollment,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    return handlePgError(res, err);
  } finally {
    client.release();
  }
}

router.post("/", (req, res) => handleCreateEnrollment(req, res));

router.post("/:student_id", (req, res) => {
  const { student_id } = req.params;
  if (!isValidUuid(student_id)) {
    return res.status(400).json({ error: "student_id must be a valid UUID" });
  }
  return handleCreateEnrollment(req, res, student_id);
});


// 4. PATCH /admin/enrollments/:student_academic_year_id/status
// Update student's status for a specific academic year & bump last_updated only when status changes
router.patch("/:student_academic_year_id/status", async (req, res) => {
  const { student_academic_year_id: sayId } = req.params;
  if (!isValidUuid(sayId)) {
    return res
      .status(400)
      .json({ error: "student_academic_year_id must be a valid UUID" });
  }

  const body = req.body ?? {};
  const newStatus = cleanText(body.status)?.toLowerCase();

  if (!newStatus || !ALLOWED_STATUSES.has(newStatus)) {
    return res.status(400).json({
      error: "Valid status is required. Allowed values: active, inactive, complete",
    });
  }

  try {
    const result = await pool.query(
      `
      UPDATE public.students_in_academic_year
      SET
        last_updated = CASE
          WHEN status IS DISTINCT FROM $1::public.status_type THEN NOW()
          ELSE last_updated
        END,
        status = $1::public.status_type
      WHERE id = $2::uuid
        AND deleted_at IS NULL
      RETURNING id AS student_academic_year_id, student_id, academic_year_id, status, last_updated;
      `,
      [newStatus, sayId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: "Active student enrollment not found",
      });
    }

    return res.json(result.rows[0]);
  } catch (err) {
    return handlePgError(res, err);
  }
});

// 5. PATCH /admin/enrollments/:student_academic_year_id/classes
// Update doa, doc, note, batch_id, medium on public.passed (single object or array)
router.patch("/:student_academic_year_id/classes", async (req, res) => {
  const { student_academic_year_id: sayId } = req.params;
  if (!isValidUuid(sayId)) {
    return res
      .status(400)
      .json({ error: "student_academic_year_id must be a valid UUID" });
  }

  const rawItems = Array.isArray(req.body)
    ? req.body
    : Array.isArray(req.body?.classes)
      ? req.body.classes
      : [req.body];

  if (rawItems.length === 0 || !rawItems[0]) {
    return res.status(400).json({
      error: "Provide at least one class object with class_id",
    });
  }

  const passedCheck = validatePassedItems(rawItems, { requireClassId: true });
  if (passedCheck.error) {
    return res.status(400).json({ error: passedCheck.error });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const sayCheck = await client.query(
      `
      SELECT id
      FROM public.students_in_academic_year
      WHERE id = $1::uuid
        AND deleted_at IS NULL;
      `,
      [sayId]
    );
    if (sayCheck.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: "Active student enrollment not found",
      });
    }

    const updatedRows = [];

    for (const p of passedCheck.data) {
      const sets = [];
      const vals = [];

      if (p.hasBatchId) {
        vals.push(p.batchId);
        sets.push(`batch_id = $${vals.length}::uuid`);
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
      if (p.hasMedium) {
        vals.push(p.medium);
        sets.push(`medium = $${vals.length}::public.medium_type`);
      }

      if (sets.length === 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: `No updatable fields provided for class_id ${p.classId}`,
        });
      }

      vals.push(sayId, p.classId);
      const updRes = await client.query(
        `
        UPDATE public.passed
        SET ${sets.join(", ")}
        WHERE student_academic_year_id = $${vals.length - 1}::uuid
          AND class_id = $${vals.length}::uuid
          AND deleted_at IS NULL
        RETURNING
          student_academic_year_id,
          class_id,
          batch_id,
          medium,
          doa,
          doc,
          note;
        `,
        vals
      );

      if (updRes.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          error: `Active class entry not found for class_id ${p.classId}`,
        });
      }

      updatedRows.push(updRes.rows[0]);
    }

    await client.query("COMMIT");
    return res.json(Array.isArray(req.body) || Array.isArray(req.body?.classes)
      ? { classes: updatedRows }
      : updatedRows[0]
    );
  } catch (err) {
    await client.query("ROLLBACK");
    return handlePgError(res, err);
  } finally {
    client.release();
  }
});

// 6. PATCH /admin/enrollments/:student_academic_year_id/subjects
// Update status, amount_decided (and medium if sent) on public.studies;
// bumps last_updated only when status changes
router.patch("/:student_academic_year_id/subjects", async (req, res) => {
  const { student_academic_year_id: sayId } = req.params;
  if (!isValidUuid(sayId)) {
    return res
      .status(400)
      .json({ error: "student_academic_year_id must be a valid UUID" });
  }

  const rawItems = Array.isArray(req.body)
    ? req.body
    : Array.isArray(req.body?.subjects)
      ? req.body.subjects
      : [req.body];

  if (rawItems.length === 0 || !rawItems[0]) {
    return res.status(400).json({
      error: "Provide at least one subject object with subject_id",
    });
  }

  const studiesCheck = validateStudiesItems(rawItems, { requireMedium: false });
  if (studiesCheck.error) {
    return res.status(400).json({ error: studiesCheck.error });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const sayCheck = await client.query(
      `
      SELECT id
      FROM public.students_in_academic_year
      WHERE id = $1::uuid
        AND deleted_at IS NULL;
      `,
      [sayId]
    );
    if (sayCheck.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: "Active student enrollment not found",
      });
    }

    const updatedRows = [];

    for (const st of studiesCheck.data) {
      const sets = [];
      const vals = [];

      if (st.hasStatus) {
        vals.push(st.status);
        const statusParam = `$${vals.length}::public.status_type`;
        sets.push(
          `last_updated = CASE WHEN status IS DISTINCT FROM ${statusParam} THEN NOW() ELSE last_updated END`
        );
        sets.push(`status = ${statusParam}`);
      }
      if (st.hasAmount) {
        if (st.amountDecided === null) {
          await client.query("ROLLBACK");
          return res.status(400).json({
            error: "amount_decided must be a non-negative number",
          });
        }
        vals.push(st.amountDecided);
        sets.push(`amount_decided = $${vals.length}`);
      }
      if (st.hasMedium && st.medium) {
        vals.push(st.medium);
        sets.push(`medium = $${vals.length}::public.medium_type`);
      }

      if (sets.length === 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: `No updatable fields provided for subject_id ${st.subjectId}`,
        });
      }

      vals.push(sayId, st.subjectId);
      const updRes = await client.query(
        `
        UPDATE public.studies
        SET ${sets.join(", ")}
        WHERE student_academic_year_id = $${vals.length - 1}::uuid
          AND subject_id = $${vals.length}::uuid
          AND deleted_at IS NULL
        RETURNING
          student_academic_year_id,
          subject_id,
          medium,
          amount_decided,
          status,
          last_updated;
        `,
        vals
      );

      if (updRes.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          error: `Active subject entry not found for subject_id ${st.subjectId}`,
        });
      }

      updatedRows.push(updRes.rows[0]);
    }

    await client.query("COMMIT");
    return res.json(Array.isArray(req.body) || Array.isArray(req.body?.subjects)
      ? { subjects: updatedRows }
      : updatedRows[0]
    );
  } catch (err) {
    await client.query("ROLLBACK");
    return handlePgError(res, err);
  } finally {
    client.release();
  }
});


// 3. Partial update of student, contacts, academic year enrollment, passed & studies
router.patch("/:student_id/:academic_year_id", async (req, res) => {
  const { student_id } = req.params;
  if (!isValidUuid(student_id)) {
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
  if (
    body.student !== undefined &&
    (typeof body.student !== "object" ||
      body.student === null ||
      Array.isArray(body.student))
  ) {
    return res.status(400).json({ error: "student section must be an object" });
  }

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
      error: "Invalid student.status. Allowed values: active, inactive, complete",
    });
  }
  if (!lastUpdatedParsed.valid || lastUpdatedParsed.value === null) {
    return res.status(400).json({
      error: "student.last_updated must be a valid ISO timestamp",
    });
  }

  const passedCheck = validatePassedItems(
    hasOwn(body, "passed") ? normalizeArraySection(body.passed) : [],
    { requireClassId: true }
  );
  if (passedCheck.error) {
    return res.status(400).json({ error: passedCheck.error });
  }

  const studiesCheck = validateStudiesItems(
    hasOwn(body, "studies") ? normalizeArraySection(body.studies) : [],
    { requireMedium: false }
  );
  if (studiesCheck.error) {
    return res.status(400).json({ error: studiesCheck.error });
  }

  const validatedPassed = passedCheck.data;
  const validatedStudies = studiesCheck.data;

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const sayRes = await client.query(
      `
      SELECT say.id AS student_academic_year_id
      FROM public.students s
      INNER JOIN public.students_in_academic_year say
        ON say.student_id = s.id
       AND say.deleted_at IS NULL
      WHERE s.id = $1::uuid
        AND s.deleted_at IS NULL
        AND say.academic_year_id = $2::int;
      `,
      [student_id, academicYearId]
    );
    if (sayRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: "Active student enrollment not found for the specified academic year",
      });
    }

    const sayId = sayRes.rows[0].student_academic_year_id;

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
        WHERE id = $${vals.length}::uuid
          AND deleted_at IS NULL;
        `,
        vals
      );
    }

    if (hasContacts) {
      const cleanedContacts = [
        ...new Set(
          studentSection.contacts.map((c) => cleanText(c)).filter(Boolean)
        ),
      ];
      await client.query(
        `
        UPDATE public.student_contact
        SET deleted_at = NOW()
        WHERE student_id = $1::uuid
          AND deleted_at IS NULL;
        `,
        [student_id]
      );
      if (cleanedContacts.length > 0) {
        await attachContactsToStudent(client, student_id, cleanedContacts);
      }
    }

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
        WHERE id = $${vals.length}::uuid
          AND deleted_at IS NULL;
        `,
        vals
      );
    }

    // Composite PK upsert/revive for public.passed
    for (const p of validatedPassed) {
      const existing = await client.query(
        `
        SELECT student_academic_year_id
        FROM public.passed
        WHERE student_academic_year_id = $1::uuid
          AND class_id = $2::uuid
        FOR UPDATE;
        `,
        [sayId, p.classId]
      );

      if (existing.rows.length > 0) {
        const sets = ["deleted_at = NULL"];
        const vals = [];
        if (p.hasBatchId) {
          vals.push(p.batchId);
          sets.push(`batch_id = $${vals.length}::uuid`);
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
        if (p.hasMedium) {
          vals.push(p.medium);
          sets.push(`medium = $${vals.length}::public.medium_type`);
        }

        vals.push(sayId, p.classId);
        await client.query(
          `
          UPDATE public.passed
          SET ${sets.join(", ")}
          WHERE student_academic_year_id = $${vals.length - 1}::uuid
            AND class_id = $${vals.length}::uuid;
          `,
          vals
        );
      } else {
        await client.query(
          `
          INSERT INTO public.passed (
            student_academic_year_id,
            class_id,
            batch_id,
            note,
            doa,
            doc,
            medium
          )
          VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::timestamptz, $6::timestamptz, $7::public.medium_type);
          `,
          [
            sayId,
            p.classId,
            p.batchId,
            p.note,
            p.doa ?? null,
            p.doc ?? null,
            p.medium,
          ]
        );
      }
    }

    // Composite PK upsert/revive for public.studies
    const studiesToInsert = validatedStudies.filter((st) => st.medium !== null);
    const feeMap =
      studiesToInsert.length > 0
        ? await resolveFeeMap(client, studiesToInsert, academicYearId)
        : new Map();

    for (const st of validatedStudies) {
      const existing = await client.query(
        `
        SELECT student_academic_year_id
        FROM public.studies
        WHERE student_academic_year_id = $1::uuid
          AND subject_id = $2::uuid
        FOR UPDATE;
        `,
        [sayId, st.subjectId]
      );

      if (existing.rows.length > 0) {
        const sets = ["deleted_at = NULL"];
        const vals = [];
        if (st.hasMedium && st.medium) {
          vals.push(st.medium);
          sets.push(`medium = $${vals.length}::public.medium_type`);
        }
        if (st.hasStatus) {
          vals.push(st.status);
          sets.push(`status = $${vals.length}::public.status_type`);
        }
        if (st.hasAmount && st.amountDecided !== null) {
          vals.push(st.amountDecided);
          sets.push(`amount_decided = $${vals.length}`);
        }
        if (st.hasLastUpdated && st.lastUpdated) {
          vals.push(st.lastUpdated);
          sets.push(`last_updated = $${vals.length}::timestamptz`);
        } else {
          sets.push("last_updated = NOW()");
        }

        vals.push(sayId, st.subjectId);
        await client.query(
          `
          UPDATE public.studies
          SET ${sets.join(", ")}
          WHERE student_academic_year_id = $${vals.length - 1}::uuid
            AND subject_id = $${vals.length}::uuid;
          `,
          vals
        );
      } else {
        if (!st.medium) {
          await client.query("ROLLBACK");
          return res.status(400).json({
            error: `studies.medium is required when adding subject_id ${st.subjectId}`,
          });
        }
        const finalAmount =
          st.amountDecided !== null
            ? st.amountDecided
            : (feeMap.get(`${st.subjectId}:${st.medium}`) ?? 0);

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
          VALUES ($1::uuid, $2::uuid, $3::public.medium_type, COALESCE($4::timestamptz, NOW()), $5::public.status_type, $6);
          `,
          [sayId, st.subjectId, st.medium, st.lastUpdated ?? null, st.status, finalAmount]
        );
      }
    }

    const updatedEnrollment = await fetchEnrollmentDetails(
      client,
      student_id,
      academicYearId
    );
    await client.query("COMMIT");

    return res.json(updatedEnrollment);
  } catch (err) {
    await client.query("ROLLBACK");
    return handlePgError(res, err);
  } finally {
    client.release();
  }
});




export default router;
