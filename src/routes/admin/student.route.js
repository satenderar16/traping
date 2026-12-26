import { Router } from "express";
import { pool } from "../../config/db.js";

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

async function getActiveContacts(client, studentId) {
  const { rows } = await client.query(
    `
    SELECT
      c.id,
      c.contact,
      c.created_at,
      c.deleted_at,
      sc.id AS student_contact_id
    FROM public.student_contact sc
    INNER JOIN public.contacts c
      ON c.id = sc.contact_id
     AND c.deleted_at IS NULL
    WHERE sc.student_id = $1
      AND sc.deleted_at IS NULL
    ORDER BY c.created_at ASC, c.contact ASC;
    `,
    [studentId],
  );
  return rows;
}

// Upsert contact records and link them to studentId via public.student_contact
async function attachContactsToStudent(client, studentId, contactNumbers) {
  for (const phoneNumber of contactNumbers) {
    // Reuse an active contact row with the same number if one exists, otherwise insert
    let contactRes = await client.query(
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

    let contactId = contactRes.rows[0]?.id;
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

// GET /admin/students — List active students (supports ?search=...)
router.get("/", async (req, res) => {
  const search = cleanText(req.query.search);

  try {
    const values = [];
    let searchClause = "";

    if (search) {
      values.push(`%${search}%`);
      searchClause = `
        AND (
          s.name ILIKE $1
          OR s.father_name ILIKE $1
          OR EXISTS (
            SELECT 1
            FROM public.student_contact sc_search
            INNER JOIN public.contacts c_search
              ON c_search.id = sc_search.contact_id
             AND c_search.deleted_at IS NULL
            WHERE sc_search.student_id = s.id
              AND sc_search.deleted_at IS NULL
              AND c_search.contact ILIKE $1
          )
        )
      `;
    }

    const { rows } = await pool.query(
      `
      SELECT
        s.id,
        s.name,
        s.father_name,
        s.created_at,
        COALESCE(
          ARRAY_AGG(DISTINCT c.contact) FILTER (WHERE c.contact IS NOT NULL),
          '{}'
        ) AS contacts,
        COALESCE(
          JSON_AGG(
            DISTINCT JSONB_BUILD_OBJECT(
              'student_academic_year_id', say.id,
              'academic_year_id', ay.id,
              'academic_year', ay.year,
              'status', say.status
            )
          ) FILTER (WHERE say.id IS NOT NULL),
          '[]'
        ) AS enrollments
      FROM public.students s
      LEFT JOIN public.student_contact sc
        ON sc.student_id = s.id
       AND sc.deleted_at IS NULL
      LEFT JOIN public.contacts c
        ON c.id = sc.contact_id
       AND c.deleted_at IS NULL
      LEFT JOIN public.students_in_academic_year say
        ON say.student_id = s.id
       AND say.deleted_at IS NULL
      LEFT JOIN public.academic_year ay
        ON ay.id = say.academic_year_id
       AND ay.deleted_at IS NULL
      WHERE s.deleted_at IS NULL
        ${searchClause}
      GROUP BY s.id, s.name, s.father_name, s.created_at
      ORDER BY s.name ASC;
      `,
      values,
    );

    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// GET /admin/students/:id — Full details for a single active student
router.get("/:id", async (req, res) => {
  const { id } = req.params;

  try {
    const studentRes = await pool.query(
      `
      SELECT id, name, father_name, created_at, deleted_at
      FROM public.students
      WHERE id = $1
        AND deleted_at IS NULL;
      `,
      [id],
    );

    if (studentRes.rows.length === 0) {
      return res.status(404).json({ error: "Active student not found" });
    }

    const [contactsRes, enrollmentsRes] = await Promise.all([
      pool.query(
        `
        SELECT
          c.id,
          c.contact,
          c.created_at,
          sc.id AS student_contact_id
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
          COALESCE(
            JSON_AGG(
              DISTINCT JSONB_BUILD_OBJECT(
                'study_id', st.id,
                'subject_id', sub.id,
                'subject_name', sub.name,
                'medium', st.medium,
                'amount_decided', st.amount_decided,
                'status', st.status
              )
            ) FILTER (WHERE st.id IS NOT NULL),
            '[]'
          ) AS studies,
          COALESCE(
            JSON_AGG(
              DISTINCT JSONB_BUILD_OBJECT(
                'passed_id', p.id,
                'class_id', cl.id,
                'class_name', cl.name,
                'medium', p.medium,
                'batch', p.batch,
                'doa', p.doa,
                'doc', p.doc,
                'note', p.note
              )
            ) FILTER (WHERE p.id IS NOT NULL),
            '[]'
          ) AS classes
        FROM public.students_in_academic_year say
        LEFT JOIN public.academic_year ay
          ON ay.id = say.academic_year_id
         AND ay.deleted_at IS NULL
        LEFT JOIN public.studies st
          ON st.student_academic_year_id = say.id
         AND st.deleted_at IS NULL
        LEFT JOIN public.subjects sub
          ON sub.id = st.subject_id
         AND sub.deleted_at IS NULL
        LEFT JOIN public.passed p
          ON p.student_academic_year_id = say.id
         AND p.deleted_at IS NULL
        LEFT JOIN public.classes cl
          ON cl.id = p.class_id
         AND cl.deleted_at IS NULL
        WHERE say.student_id = $1
          AND say.deleted_at IS NULL
        GROUP BY say.id, say.status, say.last_updated, ay.id, ay.year
        ORDER BY ay.id DESC;
        `,
        [id],
      ),
    ]);

    const student = studentRes.rows[0];
    return res.json({
      id: student.id,
      student,
      contacts: contactsRes.rows,
      enrollments: enrollmentsRes.rows,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// POST /admin/students — Create student + link initial contacts via student_contact

router.post("/", async (req, res) => {
  const { name, father_name = null, contacts = [] } = req.body;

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
      INSERT INTO public.students (name, father_name)
      VALUES ($1, $2)
      RETURNING id, name, father_name, created_at, deleted_at;
      `,
      [name.trim(), cleanedFatherName],
    );
    const student = studentRes.rows[0];

    if (contactList.length > 0) {
      await attachContactsToStudent(client, student.id, contactList);
    }

    const savedContacts = await getActiveContacts(client, student.id);

    await client.query("COMMIT");
    return res.status(201).json({
      id: student.id,
      student,
      contacts: savedContacts,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    return res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// PUT /admin/students/:id — Update student details and ADD new contacts (keeps old ones)

router.put("/:id", async (req, res) => {
  const { id } = req.params;
  const { name, father_name = null, contacts = [] } = req.body;

  if (!name || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ error: "name is required for PUT" });
  }
  if (contacts !== undefined && !Array.isArray(contacts)) {
    return res.status(400).json({ error: "contacts must be an array" });
  }

  const incomingContacts = normalizeContacts(contacts);
  const cleanedFatherName = cleanText(father_name);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const studentRes = await client.query(
      `
      UPDATE public.students
      SET name = $1,
          father_name = $2
      WHERE id = $3
        AND deleted_at IS NULL
      RETURNING id, name, father_name, created_at, deleted_at;
      `,
      [name.trim(), cleanedFatherName, id],
    );

    if (studentRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Active student not found" });
    }

    if (incomingContacts.length > 0) {
      await attachContactsToStudent(client, id, incomingContacts);
    }

    const allActiveContacts = await getActiveContacts(client, id);

    await client.query("COMMIT");
    return res.json({
      id: studentRes.rows[0].id,
      student: studentRes.rows[0],
      contacts: allActiveContacts,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    return res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// PATCH /admin/students/:id — Partial update; if contacts are provided, replace active student_contact links
router.patch("/:id", async (req, res) => {
  const { id } = req.params;
  const { name, father_name, contacts } = req.body;

  const hasName = Object.prototype.hasOwnProperty.call(req.body, "name");
  const hasFatherName = Object.prototype.hasOwnProperty.call(
    req.body,
    "father_name",
  );
  const hasContacts = Object.prototype.hasOwnProperty.call(
    req.body,
    "contacts",
  );

  if (!hasName && !hasFatherName && !hasContacts) {
    return res
      .status(400)
      .json({ error: "Provide at least one of: name, father_name, contacts" });
  }
  if (hasName && (!name || typeof name !== "string" || !name.trim())) {
    return res.status(400).json({ error: "name cannot be empty" });
  }
  if (hasContacts && !Array.isArray(contacts)) {
    return res.status(400).json({ error: "contacts must be an array" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const existingRes = await client.query(
      `
      SELECT id, name, father_name, created_at, deleted_at
      FROM public.students
      WHERE id = $1
        AND deleted_at IS NULL;
      `,
      [id],
    );

    if (existingRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Active student not found" });
    }

    let student = existingRes.rows[0];

    if (hasName || hasFatherName) {
      const updates = [];
      const values = [];

      if (hasName) {
        values.push(name.trim());
        updates.push(`name = $${values.length}`);
      }
      if (hasFatherName) {
        values.push(cleanText(father_name));
        updates.push(`father_name = $${values.length}`);
      }

      values.push(id);
      const updateRes = await client.query(
        `
        UPDATE public.students
        SET ${updates.join(", ")}
        WHERE id = $${values.length}
          AND deleted_at IS NULL
        RETURNING id, name, father_name, created_at, deleted_at;
        `,
        values,
      );
      student = updateRes.rows[0];
    }

    if (hasContacts) {
      const replacementContacts = normalizeContacts(contacts);

      // Soft-delete previous active links for this student in student_contact
      await client.query(
        `
        UPDATE public.student_contact
        SET deleted_at = NOW()
        WHERE student_id = $1
          AND deleted_at IS NULL;
        `,
        [id],
      );

      if (replacementContacts.length > 0) {
        await attachContactsToStudent(client, id, replacementContacts);
      }
    }

    const activeContacts = await getActiveContacts(client, id);

    await client.query("COMMIT");
    return res.json({
      id: student.id,
      student,
      contacts: activeContacts,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    return res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

export default router;
