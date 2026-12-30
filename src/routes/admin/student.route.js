import { Router } from "express";
import { pool } from "../../config/db.js";
import {
  PAGINATION,
  STUDENT_ID_REGEX,
  isValidUuid,
  parsePagination,
} from "../../config/constants.js";

const router = Router();

function normalizeContacts(rawContacts) {
  if (!Array.isArray(rawContacts)) return [];
  return [
    ...new Set(rawContacts.map((item) => String(item).trim()).filter(Boolean)),
  ];
}

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeStudentCode(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return STUDENT_ID_REGEX.test(trimmed) ? trimmed : null;
}

function handlePgError(res, err) {
  if (err?.code === "22P02") {
    return res.status(400).json({ error: "Invalid identifier format" });
  }
  if (err?.code === "23505") {
    return res.status(409).json({ error: "student_id already exists" });
  }
  return res.status(500).json({ error: err.message });
}

async function attachContactsToStudent(client, studentUuid, contactList) {
  for (const rawContact of contactList) {
    const contactValue =
      typeof rawContact === "string"
        ? rawContact.trim()
        : rawContact?.contact?.trim();
    if (!contactValue) continue;

    // Reuse an existing contacts row so siblings can share the same number
    const existing = await client.query(
      `
      SELECT id, deleted_at
      FROM public.contacts
      WHERE contact = $1
      ORDER BY (deleted_at IS NULL) DESC, created_at ASC
      LIMIT 1;
      `,
      [contactValue],
    );

    let contactUuid;
    if (existing.rows.length === 0) {
      const inserted = await client.query(
        `
        INSERT INTO public.contacts (contact)
        VALUES ($1)
        RETURNING id;
        `,
        [contactValue],
      );
      contactUuid = inserted.rows[0].id;
    } else {
      contactUuid = existing.rows[0].id;
      if (existing.rows[0].deleted_at !== null) {
        await client.query(
          `
          UPDATE public.contacts
          SET deleted_at = NULL
          WHERE id = $1;
          `,
          [contactUuid],
        );
      }
    }

    // Composite PK (student_id, contact_id) prevents duplicate links for the same student
    await client.query(
      `
      INSERT INTO public.student_contact (student_id, contact_id)
      VALUES ($1, $2)
      ON CONFLICT (student_id, contact_id) DO UPDATE
        SET deleted_at = NULL;
      `,
      [studentUuid, contactUuid],
    );
  }
}


async function getActiveContacts(client, studentUuid) {
  const res = await client.query(
    `
    SELECT c.contact
    FROM public.student_contact sc
    INNER JOIN public.contacts c
      ON c.id = sc.contact_id
     AND c.deleted_at IS NULL
    WHERE sc.student_id = $1
      AND sc.deleted_at IS NULL
    ORDER BY c.created_at ASC, c.contact ASC;
    `,
    [studentUuid],
  );
  return res.rows.map((r) => r.contact);
}

async function syncStudentContacts(client, studentUuid, contactList) {
  const contactIds = [];

  for (const rawContact of contactList) {
    const contactValue =
      typeof rawContact === "string"
        ? rawContact.trim()
        : rawContact?.contact?.trim();
    if (!contactValue) continue;

    const existing = await client.query(
      `
      SELECT id, deleted_at
      FROM public.contacts
      WHERE contact = $1
      ORDER BY (deleted_at IS NULL) DESC, created_at ASC
      LIMIT 1;
      `,
      [contactValue],
    );

    let contactUuid;
    if (existing.rows.length === 0) {
      const inserted = await client.query(
        `
        INSERT INTO public.contacts (contact)
        VALUES ($1)
        RETURNING id;
        `,
        [contactValue],
      );
      contactUuid = inserted.rows[0].id;
    } else {
      contactUuid = existing.rows[0].id;
      if (existing.rows[0].deleted_at !== null) {
        await client.query(
          `
          UPDATE public.contacts
          SET deleted_at = NULL
          WHERE id = $1;
          `,
          [contactUuid],
        );
      }
    }

    await client.query(
      `
      INSERT INTO public.student_contact (student_id, contact_id)
      VALUES ($1, $2)
      ON CONFLICT (student_id, contact_id) DO UPDATE
        SET deleted_at = NULL;
      `,
      [studentUuid, contactUuid],
    );

    if (!contactIds.includes(contactUuid)) {
      contactIds.push(contactUuid);
    }
  }

  return contactIds;
}



// GET /admin/students — List active students
// Supports ?search=...&academic_year=...&class=...&subject=...&limit=...&offset=...
router.get("/", async (req, res) => {
  const search = cleanText(req.query.search);
  const academicYearParam = cleanText(req.query.academic_year);
  const classParam = cleanText(req.query.class);
  const subjectParam = cleanText(req.query.subject);
  const { limit, offset } = parsePagination(req.query);

  const values = [];
  const conditions = ["s.deleted_at IS NULL"];

  if (search) {
    values.push(`%${search}%`);
    const idx = values.length;
    conditions.push(`
      (
        s.student_id ILIKE $${idx}
        OR s.name ILIKE $${idx}
        OR s.father_name ILIKE $${idx}
        OR EXISTS (
          SELECT 1
          FROM public.student_contact sc_search
          INNER JOIN public.contacts c_search
            ON c_search.id = sc_search.contact_id
           AND c_search.deleted_at IS NULL
          WHERE sc_search.student_id = s.id
            AND sc_search.deleted_at IS NULL
            AND c_search.contact ILIKE $${idx}
        )
      )
    `);
  }

  if (academicYearParam) {
    const isNumericId = /^\d+$/.test(academicYearParam);
    values.push(isNumericId ? Number(academicYearParam) : academicYearParam);
    const idx = values.length;
    conditions.push(`
      EXISTS (
        SELECT 1
        FROM public.students_in_academic_year say_f
        INNER JOIN public.academic_year ay_f
          ON ay_f.id = say_f.academic_year_id
         AND ay_f.deleted_at IS NULL
        WHERE say_f.student_id = s.id
          AND say_f.deleted_at IS NULL
          AND ${isNumericId ? `ay_f.id = $${idx}` : `ay_f.year = $${idx}`}
      )
    `);
  }

  if (classParam) {
    const isUuid = isValidUuid(classParam);
    values.push(classParam);
    const idx = values.length;
    conditions.push(`
      EXISTS (
        SELECT 1
        FROM public.students_in_academic_year say_c
        INNER JOIN public.passed p_c
          ON p_c.student_academic_year_id = say_c.id
         AND p_c.deleted_at IS NULL
        INNER JOIN public.classes cl_c
          ON cl_c.id = p_c.class_id
         AND cl_c.deleted_at IS NULL
        WHERE say_c.student_id = s.id
          AND say_c.deleted_at IS NULL
          AND ${isUuid ? `cl_c.id = $${idx}::uuid` : `cl_c.name ILIKE $${idx}`}
      )
    `);
  }

  if (subjectParam) {
    const isUuid = isValidUuid(subjectParam);
    values.push(subjectParam);
    const idx = values.length;
    conditions.push(`
      EXISTS (
        SELECT 1
        FROM public.students_in_academic_year say_s
        INNER JOIN public.studies st_s
          ON st_s.student_academic_year_id = say_s.id
         AND st_s.deleted_at IS NULL
        INNER JOIN public.subjects sub_s
          ON sub_s.id = st_s.subject_id
         AND sub_s.deleted_at IS NULL
        WHERE say_s.student_id = s.id
          AND say_s.deleted_at IS NULL
          AND ${isUuid ? `sub_s.id = $${idx}::uuid` : `sub_s.name ILIKE $${idx}`}
      )
    `);
  }

  const whereClause = `WHERE ${conditions.join("\n        AND ")}`;

  try {
    const dataValues = [...values, limit + 1, offset];
    const limitIdx = values.length + 1;
    const offsetIdx = values.length + 2;

    const [countRes, dataRes] = await Promise.all([
      pool.query(
        `
        SELECT COUNT(*)::int AS total
        FROM public.students s
        ${whereClause};
        `,
        values,
      ),
      pool.query(
        `
        WITH paged_students AS (
          SELECT
            s.id,
            s.student_id,
            s.name,
            s.father_name,
            s.created_at
          FROM public.students s
          ${whereClause}
          ORDER BY s.name ASC, s.id ASC
          LIMIT $${limitIdx} OFFSET $${offsetIdx}
        )
        SELECT
          ps.id,
          ps.student_id,
          ps.name,
          ps.father_name,
          ps.created_at,
          COALESCE(contacts_agg.contacts, '{}'::text[]) AS contacts,
          COALESCE(enrollments_agg.enrollments, '[]'::jsonb) AS enrollments
        FROM paged_students ps
        LEFT JOIN LATERAL (
          SELECT ARRAY_AGG(c.contact ORDER BY c.created_at ASC, c.contact ASC) AS contacts
          FROM public.student_contact sc
          INNER JOIN public.contacts c
            ON c.id = sc.contact_id
           AND c.deleted_at IS NULL
          WHERE sc.student_id = ps.id
            AND sc.deleted_at IS NULL
        ) contacts_agg ON TRUE
        LEFT JOIN LATERAL (
          SELECT JSONB_AGG(
            JSONB_BUILD_OBJECT(
              'student_academic_year_id', say.id,
              'academic_year_id', ay.id,
              'academic_year', ay.year,
              'status', say.status
            )
            ORDER BY ay.id DESC NULLS LAST
          ) AS enrollments
          FROM public.students_in_academic_year say
          LEFT JOIN public.academic_year ay
            ON ay.id = say.academic_year_id
           AND ay.deleted_at IS NULL
          WHERE say.student_id = ps.id
            AND say.deleted_at IS NULL
        ) enrollments_agg ON TRUE
        ORDER BY ps.name ASC, ps.id ASC;
        `,
        dataValues,
      ),
    ]);

    const rows = dataRes.rows;
    const hasNext = rows.length > limit;
    const pageRows = hasNext ? rows.slice(0, limit) : rows;
    const hasPrev = offset !== 0;

    return res.json({
      data: pageRows,
      pagination: {
        total: countRes.rows[0]?.total ?? 0,
        limit,
        offset,
        has_next: hasNext,
        has_prev: hasPrev,
      },
    });
  } catch (err) {
    return handlePgError(res, err);
  }
});


// GET /admin/students/:id — Full details for a single active student
router.get("/:id", async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: "Invalid student id UUID" });
  }

  try {
    const studentRes = await pool.query(
      `
      SELECT id, student_id, name, father_name, created_at, deleted_at
      FROM public.students
      WHERE id = $1
        AND deleted_at IS NULL;
      `,
      [id],
    );

    if (studentRes.rows.length === 0) {
      return res.status(404).json({ error: "Active student not found" });
    }

    const [contactsRes, academicYearsRes] = await Promise.all([
      pool.query(
        `
        SELECT
          c.contact
        FROM public.student_contact sc
        INNER JOIN public.contacts c
          ON c.id = sc.contact_id
         AND c.deleted_at IS NULL
        WHERE sc.student_id = $1
          AND sc.deleted_at IS NULL
        ORDER BY c.created_at ASC, c.contact ASC;
        `,
        [id],
      ),
      pool.query(
        `
        SELECT
          say.id AS student_academic_year_id,
          say.status,
          say.last_updated,
          ay.id AS academic_year_id,
          ay.year AS academic_year,
          COALESCE(studies_agg.studies, '[]'::jsonb) AS studies,
          COALESCE(classes_agg.classes, '[]'::jsonb) AS classes
        FROM public.students_in_academic_year say
        LEFT JOIN public.academic_year ay
          ON ay.id = say.academic_year_id
         AND ay.deleted_at IS NULL
        LEFT JOIN LATERAL (
          SELECT JSONB_AGG(
            JSONB_BUILD_OBJECT(
              'subject_id', sub.id,
              'subject_name', sub.name,
              'batch_id', b.id,
              'batch_name', b.name,
              'batch_start_at', b.start_at,
              'batch_end_at', b.end_at,
              'medium', st.medium,
              'amount_decided', st.amount_decided,
              'status', st.status,
              'last_updated', st.last_updated
            )
            ORDER BY sub.name ASC
          ) AS studies
          FROM public.studies st
          INNER JOIN public.subjects sub
            ON sub.id = st.subject_id
           AND sub.deleted_at IS NULL
          LEFT JOIN public.batch b
            ON b.id = st.batch_id
           AND b.deleted_at IS NULL
          WHERE st.student_academic_year_id = say.id
            AND st.deleted_at IS NULL
        ) studies_agg ON TRUE
        LEFT JOIN LATERAL (
          SELECT JSONB_AGG(
            JSONB_BUILD_OBJECT(
              'class_id', cl.id,
              'class_name', cl.name,
              'batch_id', pb.id,
              'batch_name', pb.name,
              'batch_start_at', pb.start_at,
              'batch_end_at', pb.end_at,
              'medium', p.medium,
              'doa', p.doa,
              'doc', p.doc,
              'note', p.note
            )
            ORDER BY cl.name ASC
          ) AS classes
          FROM public.passed p
          INNER JOIN public.classes cl
            ON cl.id = p.class_id
           AND cl.deleted_at IS NULL
          LEFT JOIN public.batch pb
            ON pb.id = p.batch_id
           AND pb.deleted_at IS NULL
          WHERE p.student_academic_year_id = say.id
            AND p.deleted_at IS NULL
        ) classes_agg ON TRUE
        WHERE say.student_id = $1
          AND say.deleted_at IS NULL
        ORDER BY ay.id DESC;
        `,
        [id],
      ),
    ]);

    const student = studentRes.rows[0];
    return res.json({
      id: student.id,
      student: {
        ...student,
        contacts: contactsRes.rows,
      },
      academic_years: academicYearsRes.rows,
    });
  } catch (err) {
    return handlePgError(res, err);
  }
});



// POST /admin/students — Create student (10-digit code in body.id) + link initial contacts via student_contact
router.post("/", async (req, res) => {
  const { id, name, father_name = null, contacts = [] } = req.body;

  const normalizedStudentId = normalizeStudentCode(id);
  console.log(normalizedStudentId,"here is my Id: ");
  if (!normalizedStudentId) {
    return res
      .status(400)
      .json({ error: "id is required and must be exactly 10 digits" });
  }
  if (!name || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ error: "name is required" });
  }
  if (contacts !== undefined && !Array.isArray(contacts)) {
    return res.status(400).json({ error: "contacts must be an array" });
  }

  const contactList = normalizeContacts(contacts);
  const cleanedFatherName = cleanText(father_name);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const studentRes = await client.query(
      `
      INSERT INTO public.students (student_id, name, father_name)
      VALUES ($1, $2, $3)
      RETURNING id, student_id, name, father_name, created_at, deleted_at;
      `,
      [normalizedStudentId, name.trim(), cleanedFatherName],
    );
    const student = studentRes.rows[0];

    if (contactList.length > 0) {
      await attachContactsToStudent(client, student.id, contactList);
    }

    const savedContacts = await getActiveContacts(client, student.id);
    const contactNumbers = savedContacts.map((item) =>
      typeof item === "string" ? item : item.contact,
    );

    await client.query("COMMIT");
    return res.status(201).json({
      id: student.id,
      student: {
        id: student.id,
        code: student.student_id,
        name: student.name,
        father_name: student.father_name,
        created_at: student.created_at,
        deleted_at: student.deleted_at,
        contacts: contactNumbers,
      },
      academic_years: [],
    });
  } catch (err) {
    await client.query("ROLLBACK");
    return handlePgError(res, err);
  } finally {
    client.release();
  }
});


// PATCH /admin/students/:id — Update student details and sync contacts (add/restore new, soft-delete removed links)
router.patch("/:id", async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: "Invalid student id UUID" });
  }

  const hasStudentId = Object.prototype.hasOwnProperty.call(req.body, "student_id");
  const hasContacts = Object.prototype.hasOwnProperty.call(req.body, "contacts");
  const { student_id, name, father_name = null, contacts } = req.body;

  const normalizedStudentId = hasStudentId
    ? normalizeStudentCode(student_id)
    : null;
  if (hasStudentId && !normalizedStudentId) {
    return res
      .status(400)
      .json({ error: "student_id must be exactly 10 digits" });
  }
  if (!name || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ error: "name is required for PUT" });
  }
  if (hasContacts && contacts !== undefined && !Array.isArray(contacts)) {
    return res.status(400).json({ error: "contacts must be an array" });
  }

  const incomingContacts = hasContacts && Array.isArray(contacts)
    ? normalizeContacts(contacts)
    : null;
  const cleanedFatherName = cleanText(father_name);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const setClauses = ["name = $1", "father_name = $2"];
    const values = [name.trim(), cleanedFatherName];

    if (hasStudentId) {
      values.push(normalizedStudentId);
      setClauses.push(`student_id = $${values.length}`);
    }

    values.push(id);
    const studentRes = await client.query(
      `
      UPDATE public.students
      SET ${setClauses.join(", ")}
      WHERE id = $${values.length}
        AND deleted_at IS NULL
      RETURNING id, student_id, name, father_name, created_at, deleted_at;
      `,
      values,
    );

    if (studentRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Active student not found" });
    }

    if (incomingContacts !== null) {
      const keepContactIds = await syncStudentContacts(client, id, incomingContacts);

      if (keepContactIds.length === 0) {
        await client.query(
          `
          UPDATE public.student_contact
          SET deleted_at = NOW()
          WHERE student_id = $1
            AND deleted_at IS NULL;
          `,
          [id],
        );
      } else {
        await client.query(
          `
          UPDATE public.student_contact
          SET deleted_at = NOW()
          WHERE student_id = $1
            AND deleted_at IS NULL
            AND NOT (contact_id = ANY($2::uuid[]));
          `,
          [id, keepContactIds],
        );
      }
    }

    const allActiveContacts = await getActiveContacts(client, id);
    const contactNumbers = allActiveContacts.map((item) =>
      typeof item === "string" ? item : item.contact,
    );

    await client.query("COMMIT");
    return res.json({
      id: studentRes.rows[0].id,
      student: {
        ...studentRes.rows[0],
        code: studentRes.rows[0].student_id,
        contacts: contactNumbers,
      },
    });
  } catch (err) {
    await client.query("ROLLBACK");
    return handlePgError(res, err);
  } finally {
    client.release();
  }
});

//  HERE: we basically don't need put with students:
// // PUT /admin/students/:id — Partial update; if contacts are provided, add to the contact list
// router.put("/:id", async (req, res) => {
//   const { id } = req.params;
//   if (!isValidUuid(id)) {
//     return res.status(400).json({ error: "Invalid student id UUID" });
//   }

//   const { student_id, name, father_name, contacts } = req.body;

//   const hasStudentId = Object.prototype.hasOwnProperty.call(
//     req.body,
//     "student_id",
//   );
//   const hasName = Object.prototype.hasOwnProperty.call(req.body, "name");
//   const hasFatherName = Object.prototype.hasOwnProperty.call(
//     req.body,
//     "father_name",
//   );
//   const hasContacts = Object.prototype.hasOwnProperty.call(
//     req.body,
//     "contacts",
//   );

//   if (!hasStudentId && !hasName && !hasFatherName && !hasContacts) {
//     return res.status(400).json({
//       error: "Provide at least one of: student_id, name, father_name, contacts",
//     });
//   }

//   const normalizedStudentId = hasStudentId
//     ? normalizeStudentCode(student_id)
//     : null;
//   if (hasStudentId && !normalizedStudentId) {
//     return res
//       .status(400)
//       .json({ error: "student_id must be exactly 10 digits" });
//   }
//   if (hasName && (!name || typeof name !== "string" || !name.trim())) {
//     return res.status(400).json({ error: "name cannot be empty" });
//   }
//   if (hasContacts && !Array.isArray(contacts)) {
//     return res.status(400).json({ error: "contacts must be an array" });
//   }

//   const client = await pool.connect();
//   try {
//     await client.query("BEGIN");

//     const existingRes = await client.query(
//       `
//       SELECT id, student_id, name, father_name, created_at, deleted_at
//       FROM public.students
//       WHERE id = $1
//         AND deleted_at IS NULL;
//       `,
//       [id],
//     );

//     if (existingRes.rows.length === 0) {
//       await client.query("ROLLBACK");
//       return res.status(404).json({ error: "Active student not found" });
//     }

//     let student = existingRes.rows[0];

//     if (hasStudentId || hasName || hasFatherName) {
//       const updates = [];
//       const values = [];

//       if (hasStudentId) {
//         values.push(normalizedStudentId);
//         updates.push(`student_id = $${values.length}`);
//       }
//       if (hasName) {
//         values.push(name.trim());
//         updates.push(`name = $${values.length}`);
//       }
//       if (hasFatherName) {
//         values.push(cleanText(father_name));
//         updates.push(`father_name = $${values.length}`);
//       }

//       values.push(id);
//       const updateRes = await client.query(
//         `
//         UPDATE public.students
//         SET ${updates.join(", ")}
//         WHERE id = $${values.length}
//           AND deleted_at IS NULL
//         RETURNING id, student_id, name, father_name, created_at, deleted_at;
//         `,
//         values,
//       );
//       student = updateRes.rows[0];
//     }

//     if (hasContacts) {
//       const replacementContacts = normalizeContacts(contacts);

//       await client.query(
//         `
//         UPDATE public.student_contact
//         SET deleted_at = NOW()
//         WHERE student_id = $1
//           AND deleted_at IS NULL;
//         `,
//         [id],
//       );

//       if (replacementContacts.length > 0) {
//         await attachContactsToStudent(client, id, replacementContacts);
//       }
//     }

//     const activeContacts = await getActiveContacts(client, id);

//     await client.query("COMMIT");
//     return res.json({
//       id: student.id,
//       student,
//       contacts: activeContacts,
//     });
//   } catch (err) {
//     await client.query("ROLLBACK");
//     return handlePgError(res, err);
//   } finally {
//     client.release();
//   }
// });

export default router;
