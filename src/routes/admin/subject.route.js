import { Router } from 'express';
import { pool } from '../../config/db.js';
import { isValidUuid } from '../../config/constants.js';

const router = Router();


function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function handlePgError(res, err) {
  if (err?.code === '22P02') {
    return res.status(400).json({ error: 'Invalid input syntax' });
  }
  if (err?.code === '23505') {
    return res.status(409).json({ error: 'A subject with that name already exists' });
  }
  if (err?.code === '23503') {
    return res.status(400).json({ error: 'Referenced class does not exist' });
  }
  return res.status(500).json({ error: err?.message || 'Internal server error' });
}

function parseClassIds(body) {
  const hasClassId = Object.prototype.hasOwnProperty.call(body, 'class_id');
  const hasClassIds = Object.prototype.hasOwnProperty.call(body, 'class_ids');

  if (!hasClassId && !hasClassIds) {
    return { provided: false, ids: [], error: null };
  }

  let rawList = [];
  if (hasClassIds) {
    if (!Array.isArray(body.class_ids)) {
      return { provided: true, ids: [], error: 'class_ids must be an array of UUIDs' };
    }
    rawList = body.class_ids;
  } else if (body.class_id !== null && body.class_id !== undefined) {
    rawList = [body.class_id];
  }

  const normalized = [
    ...new Set(rawList.map((item) => String(item).trim()).filter(Boolean)),
  ];

  for (const id of normalized) {
    if (!isValidUuid(id)) {
      return { provided: true, ids: [], error: `Invalid class UUID: ${id}` };
    }
  }

  return { provided: true, ids: normalized, error: null };
}

async function syncSubjectClasses(client, subjectId, classIds, { replace = true } = {}) {
  if (replace) {
    if (classIds.length === 0) {
      await client.query(
        `
        UPDATE public.class_subjects
        SET deleted_at = NOW()
        WHERE subject_id = $1
          AND deleted_at IS NULL;
        `,
        [subjectId]
      );
    } else {
      await client.query(
        `
        UPDATE public.class_subjects
        SET deleted_at = NOW()
        WHERE subject_id = $1
          AND deleted_at IS NULL
          AND NOT (class_id = ANY($2::uuid[]));
        `,
        [subjectId, classIds]
      );
    }
  }

  for (const classId of classIds) {
    await client.query(
      `
      INSERT INTO public.class_subjects (class_id, subject_id, deleted_at)
      VALUES ($1::uuid, $2::uuid, NULL)
      ON CONFLICT (class_id, subject_id) DO UPDATE
        SET deleted_at = NULL;
      `,
      [classId, subjectId]
    );
  }
}

async function getSubjectWithClasses(clientOrPool, subjectId) {
  const { rows } = await clientOrPool.query(
    `
    SELECT
      sub.id,
      sub.name,
      sub.about,
      sub.deleted_at,
      COALESCE(
        JSON_AGG(
          JSON_BUILD_OBJECT('id', cl.id, 'name', cl.name)
          ORDER BY cl.name ASC
        ) FILTER (WHERE cl.id IS NOT NULL),
        '[]'::json
      ) AS classes
    FROM public.subjects sub
    LEFT JOIN public.class_subjects cs
      ON cs.subject_id = sub.id
     AND cs.deleted_at IS NULL
    LEFT JOIN public.classes cl
      ON cl.id = cs.class_id
     AND cl.deleted_at IS NULL
    WHERE sub.id = $1
      AND sub.deleted_at IS NULL
    GROUP BY sub.id, sub.name, sub.about, sub.deleted_at;
    `,
    [subjectId]
  );

  return rows[0] ?? null;
}


// GET /admin/subjects/dropdown — Lightweight list for dropdown menus (supports ?class_id=, ?search=)
router.get('/dropdown', async (req, res) => {
  const classId = cleanText(req.query.class_id);
  const search = cleanText(req.query.search);

  if (classId && !isValidUuid(classId)) {
    return res.status(400).json({ error: 'Invalid class_id UUID' });
  }

  try {
    const values = [];
    const conditions = ['s.deleted_at IS NULL'];
    let joinClause = '';

    if (classId) {
      values.push(classId);
      joinClause = `
        INNER JOIN public.class_subjects cs
          ON cs.subject_id = s.id
         AND cs.class_id = $${values.length}
      `;
    }

    if (search) {
      values.push(`%${search}%`);
      conditions.push(`s.name ILIKE $${values.length}`);
    }

    const { rows } = await pool.query(
      `
      SELECT DISTINCT s.id, s.name
      FROM public.subjects s
      ${joinClause}
      WHERE ${conditions.join(' AND ')}
      ORDER BY s.name ASC;
      `,
      values
    );

    return res.json(rows);
  } catch (err) {
    return handlePgError(res, err);
  }
});

// GET /admin/subjects — List active subjects (supports ?search=... and ?class_id=...)
router.get('/', async (req, res) => {
  const search = cleanText(req.query.search);
  const classId = cleanText(req.query.class_id);

  if (classId && !isValidUuid(classId)) {
    return res.status(400).json({ error: 'Invalid class_id UUID' });
  }

  try {
    const values = [];
    const conditions = ['sub.deleted_at IS NULL'];

    if (classId) {
      values.push(classId);
      conditions.push(
        `EXISTS (
          SELECT 1
          FROM public.class_subjects cs_flt
          INNER JOIN public.classes cl_flt
            ON cl_flt.id = cs_flt.class_id
           AND cl_flt.deleted_at IS NULL
          WHERE cs_flt.subject_id = sub.id
            AND cs_flt.class_id = $${values.length}
            AND cs_flt.deleted_at IS NULL
        )`
      );
    }

    if (search) {
      values.push(`%${search}%`);
      const idx = values.length;
      conditions.push(
        `(sub.name ILIKE $${idx}
          OR sub.about ILIKE $${idx}
          OR EXISTS (
            SELECT 1
            FROM public.class_subjects cs_srch
            INNER JOIN public.classes cl_srch
              ON cl_srch.id = cs_srch.class_id
             AND cl_srch.deleted_at IS NULL
            WHERE cs_srch.subject_id = sub.id
              AND cs_srch.deleted_at IS NULL
              AND cl_srch.name ILIKE $${idx}
          ))`
      );
    }

    const { rows } = await pool.query(
      `
      SELECT
        sub.id,
        sub.name,
        sub.about,
        sub.deleted_at,
        COALESCE(
          JSON_AGG(
            JSON_BUILD_OBJECT('id', cl.id, 'name', cl.name)
            ORDER BY cl.name ASC
          ) FILTER (WHERE cl.id IS NOT NULL),
          '[]'::json
        ) AS classes
      FROM public.subjects sub
      LEFT JOIN public.class_subjects cs
        ON cs.subject_id = sub.id
       AND cs.deleted_at IS NULL
      LEFT JOIN public.classes cl
        ON cl.id = cs.class_id
       AND cl.deleted_at IS NULL
      WHERE ${conditions.join(' AND ')}
      GROUP BY sub.id, sub.name, sub.about, sub.deleted_at
      ORDER BY sub.name ASC;
      `,
      values
    );

    return res.json(rows);
  } catch (err) {
    return handlePgError(res, err);
  }
});

// GET /admin/subjects/:id — Details for a single active subject, its classes, and fees
router.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'Invalid subject id UUID' });
  }

  try {
    const subject = await getSubjectWithClasses(pool, id);
    if (!subject) {
      return res.status(404).json({ error: 'Active subject not found' });
    }

    const feesRes = await pool.query(
      `
      SELECT
        f.id,
        f.subject_id,
        f.class_id,
        cl.name AS class_name,
        f.medium,
        f.amount,
        f.academic_year_id,
        ay.year AS academic_year,
        f.deleted_at
      FROM public.fees f
      LEFT JOIN public.classes cl
        ON cl.id = f.class_id
       AND cl.deleted_at IS NULL
      LEFT JOIN public.academic_year ay
        ON ay.id = f.academic_year_id
       AND ay.deleted_at IS NULL
      WHERE f.subject_id = $1
        AND f.deleted_at IS NULL
      ORDER BY ay.id DESC, cl.name ASC NULLS LAST, f.medium ASC;
      `,
      [id]
    );

    return res.json({
      id: subject.id,
      subject,
      fees: feesRes.rows,
    });
  } catch (err) {
    return handlePgError(res, err);
  }
});

// POST /admin/subjects — Create an independent subject and optional class links in class_subjects
router.post('/', async (req, res) => {
  const body = req.body ?? {};
  const { name, about = null } = body;

  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'name is required' });
  }

  const parsedClasses = parseClassIds(body);
  if (parsedClasses.error) {
    return res.status(400).json({ error: parsedClasses.error });
  }

  const cleanedAbout = cleanText(about);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `
      INSERT INTO public.subjects (name, about)
      VALUES ($1, $2)
      RETURNING id, name, about, deleted_at;
      `,
      [name.trim(), cleanedAbout]
    );

    const created = rows[0];
    if (parsedClasses.ids.length > 0) {
      await syncSubjectClasses(client, created.id, parsedClasses.ids, { replace: false });
    }

    const fullSubject = await getSubjectWithClasses(client, created.id);
    await client.query('COMMIT');

    return res.status(201).json({
      id: created.id,
      subject: fullSubject ?? created,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    return handlePgError(res, err);
  } finally {
    client.release();
  }
});

// PUT /admin/subjects/:id — Strict full update of an active subject and its class_subjects links
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'Invalid subject id UUID' });
  }

  const body = req.body ?? {};
  const { name, about = null } = body;

  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'name is required for PUT' });
  }

  const parsedClasses = parseClassIds(body);
  if (parsedClasses.error) {
    return res.status(400).json({ error: parsedClasses.error });
  }

  const cleanedAbout = cleanText(about);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `
      UPDATE public.subjects
      SET name = $1,
          about = $2
      WHERE id = $3
        AND deleted_at IS NULL
      RETURNING id, name, about, deleted_at;
      `,
      [name.trim(), cleanedAbout, id]
    );

    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Active subject not found' });
    }

    await syncSubjectClasses(client, id, parsedClasses.ids, { replace: true });

    const fullSubject = await getSubjectWithClasses(client, id);
    await client.query('COMMIT');

    return res.json({
      id: rows[0].id,
      subject: fullSubject ?? rows[0],
    });
  } catch (err) {
    await client.query('ROLLBACK');
    return handlePgError(res, err);
  } finally {
    client.release();
  }
});

// PATCH /admin/subjects/:id — Partial update of an active subject and/or class links
router.patch('/:id', async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'Invalid subject id UUID' });
  }

  const body = req.body ?? {};
  const { name, about } = body;

  const hasName = Object.prototype.hasOwnProperty.call(body, 'name');
  const hasAbout = Object.prototype.hasOwnProperty.call(body, 'about');
  const parsedClasses = parseClassIds(body);

  if (parsedClasses.error) {
    return res.status(400).json({ error: parsedClasses.error });
  }

  if (!hasName && !hasAbout && !parsedClasses.provided) {
    return res
      .status(400)
      .json({ error: 'Provide at least one of: name, about, class_id, class_ids' });
  }

  if (hasName && (!name || typeof name !== 'string' || !name.trim())) {
    return res.status(400).json({ error: 'name cannot be empty' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const existingRes = await client.query(
      `
      SELECT id, name, about, deleted_at
      FROM public.subjects
      WHERE id = $1
        AND deleted_at IS NULL;
      `,
      [id]
    );

    if (existingRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Active subject not found' });
    }

    let updated = existingRes.rows[0];

    if (hasName || hasAbout) {
      const updates = [];
      const values = [];

      if (hasName) {
        values.push(name.trim());
        updates.push(`name = $${values.length}`);
      }
      if (hasAbout) {
        values.push(cleanText(about));
        updates.push(`about = $${values.length}`);
      }

      values.push(id);
      const updateRes = await client.query(
        `
        UPDATE public.subjects
        SET ${updates.join(', ')}
        WHERE id = $${values.length}
          AND deleted_at IS NULL
        RETURNING id, name, about, deleted_at;
        `,
        values
      );
      updated = updateRes.rows[0];
    }

    if (parsedClasses.provided) {
      await syncSubjectClasses(client, id, parsedClasses.ids, { replace: true });
    }

    const fullSubject = await getSubjectWithClasses(client, id);
    await client.query('COMMIT');

    return res.json({
      id: updated.id,
      subject: fullSubject ?? updated,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    return handlePgError(res, err);
  } finally {
    client.release();
  }
});

export default router;
