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
    return res.status(409).json({ error: 'A class with that name already exists' });
  }
  if (err?.code === '23503') {
    return res.status(400).json({ error: 'Referenced record does not exist' });
  }
  return res.status(500).json({ error: err?.message || 'Internal server error' });
}

async function updateClassName(id, name, res) {
  try {
    const { rows } = await pool.query(
      `
      UPDATE public.classes
      SET name = $1
      WHERE id = $2
        AND deleted_at IS NULL
      RETURNING id, name, deleted_at;
      `,
      [name.trim(), id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Active class not found' });
    }

    return res.json({
      id: rows[0].id,
      class: rows[0],
    });
  } catch (err) {
    return handlePgError(res, err);
  }
}


// GET /admin/classes/dropdown — Lightweight list for dropdown menus
router.get('/dropdown', async (req, res) => {
  const search = cleanText(req.query.search);

  try {
    const values = [];
    let searchClause = '';

    if (search) {
      values.push(`%${search}%`);
      searchClause = 'AND name ILIKE $1';
    }

    const { rows } = await pool.query(
      `
      SELECT id, name
      FROM public.classes
      WHERE deleted_at IS NULL
        ${searchClause}
      ORDER BY name ASC;
      `,
      values
    );

    return res.json(rows);
  } catch (err) {
    return handlePgError(res, err);
  }
});


// GET /admin/classes — List active classes (supports ?search=...)
router.get('/', async (req, res) => {
  const search = cleanText(req.query.search);

  try {
    const values = [];
    let searchClause = '';

    if (search) {
      values.push(`%${search}%`);
      searchClause = 'AND c.name ILIKE $1';
    }

    const { rows } = await pool.query(
      `
      SELECT
        c.id,
        c.name,
        c.deleted_at,
        COUNT(DISTINCT cs.subject_id) FILTER (
          WHERE cs.deleted_at IS NULL AND s.id IS NOT NULL
        )::int AS subject_count
      FROM public.classes c
      LEFT JOIN public.class_subjects cs
        ON cs.class_id = c.id
       AND cs.deleted_at IS NULL
      LEFT JOIN public.subjects s
        ON s.id = cs.subject_id
       AND s.deleted_at IS NULL
      WHERE c.deleted_at IS NULL
        ${searchClause}
      GROUP BY c.id, c.name, c.deleted_at
      ORDER BY c.name ASC;
      `,
      values
    );

    return res.json(rows);
  } catch (err) {
    return handlePgError(res, err);
  }
});

// GET /admin/classes/:id — Details for a single active class, its subjects, and fees
router.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'Invalid class id UUID' });
  }

  try {
    const classRes = await pool.query(
      `
      SELECT id, name, deleted_at
      FROM public.classes
      WHERE id = $1
        AND deleted_at IS NULL;
      `,
      [id]
    );

    if (classRes.rows.length === 0) {
      return res.status(404).json({ error: 'Active class not found' });
    }

    const [subjectsRes, feesRes] = await Promise.all([
      pool.query(
        `
        SELECT
          s.id,
          s.name,
          s.about,
          s.deleted_at
        FROM public.class_subjects cs
        INNER JOIN public.subjects s
          ON s.id = cs.subject_id
         AND s.deleted_at IS NULL
        WHERE cs.class_id = $1
          AND cs.deleted_at IS NULL
        ORDER BY s.name ASC;
        `,
        [id]
      ),
      pool.query(
        `
        SELECT
          f.id,
          f.subject_id,
          s.name AS subject_name,
          f.class_id,
          f.medium,
          f.amount,
          f.academic_year_id,
          ay.year AS academic_year
        FROM public.fees f
        LEFT JOIN public.subjects s
          ON s.id = f.subject_id
         AND s.deleted_at IS NULL
        LEFT JOIN public.academic_year ay
          ON ay.id = f.academic_year_id
         AND ay.deleted_at IS NULL
        WHERE f.class_id = $1
          AND f.deleted_at IS NULL
        ORDER BY ay.id DESC, s.name ASC NULLS LAST, f.medium ASC;
        `,
        [id]
      ),
    ]);

    const classRecord = classRes.rows[0];
    return res.json({
      id: classRecord.id,
      class: classRecord,
      subjects: subjectsRes.rows,
      fees: feesRes.rows,
    });
  } catch (err) {
    return handlePgError(res, err);
  }
});

// POST /admin/classes — Create a class
router.post('/', async (req, res) => {
  const { name } = req.body ?? {};

  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'name is required' });
  }

  try {
    const { rows } = await pool.query(
      `
      INSERT INTO public.classes (name)
      VALUES ($1)
      RETURNING id, name, deleted_at;
      `,
      [name.trim()]
    );

    const created = rows[0];
    return res.status(201).json({
      id: created.id,
      class: created,
    });
  } catch (err) {
    return handlePgError(res, err);
  }
});

// TODO: upcoming version may need this as complex system become it need put method
// // PUT /admin/classes/:id — Full update of an active class
// router.put('/:id', async (req, res) => {
//   const { id } = req.params;
//   if (!isValidUuid(id)) {
//     return res.status(400).json({ error: 'Invalid class id UUID' });
//   }

//   const { name } = req.body ?? {};
//   if (!name || typeof name !== 'string' || !name.trim()) {
//     return res.status(400).json({ error: 'name is required for PUT' });
//   }

//   return updateClassName(id, name, res);
// });

// PATCH /admin/classes/:id — Partial update of an active class
router.patch('/:id', async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'Invalid class id UUID' });
  }

  const body = req.body ?? {};
  const hasName = Object.prototype.hasOwnProperty.call(body, 'name');
  const { name } = body;

  if (!hasName) {
    return res
      .status(400)
      .json({ error: 'Provide at least one field to update: name' });
  }

  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'name cannot be empty' });
  }

  return updateClassName(id, name, res);
});

// POST /admin/classes/:classId/subjects — Add (or restore) a subject on a class
router.post('/:classId/subjects', async (req, res) => {
  const { classId } = req.params;
  if (!isValidUuid(classId)) {
    return res.status(400).json({ error: 'Invalid classId UUID' });
  }

  const body = req.body ?? {};
  const subjectId = cleanText(body.subject_id);
  if (!subjectId || !isValidUuid(subjectId)) {
    return res.status(400).json({ error: 'Valid subject_id UUID is required' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Ensure both the class and subject exist and are active
    const [classRes, subjectRes] = await Promise.all([
      client.query(
        `SELECT id FROM public.classes WHERE id = $1 AND deleted_at IS NULL;`,
        [classId]
      ),
      client.query(
        `SELECT id FROM public.subjects WHERE id = $1 AND deleted_at IS NULL;`,
        [subjectId]
      ),
    ]);

    if (classRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Active class not found' });
    }
    if (subjectRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Active subject not found' });
    }

    // Revive if soft-deleted, otherwise insert (composite PK: class_id, subject_id)
    const existingRes = await client.query(
      `
      SELECT class_id, subject_id, deleted_at
      FROM public.class_subjects
      WHERE class_id = $1
        AND subject_id = $2
      FOR UPDATE;
      `,
      [classId, subjectId]
    );

    let assignment;
    let statusCode = 201;

    if (existingRes.rows.length > 0) {
      const row = existingRes.rows[0];
      if (row.deleted_at === null) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'Subject is already assigned to this class',
        });
      }

      const revivedRes = await client.query(
        `
        UPDATE public.class_subjects
        SET deleted_at = NULL
        WHERE class_id = $1
          AND subject_id = $2
        RETURNING class_id, subject_id, deleted_at;
        `,
        [classId, subjectId]
      );
      assignment = revivedRes.rows[0];
      statusCode = 200;
    } else {
      const insertRes = await client.query(
        `
        INSERT INTO public.class_subjects (class_id, subject_id)
        VALUES ($1, $2)
        RETURNING class_id, subject_id, deleted_at;
        `,
        [classId, subjectId]
      );
      assignment = insertRes.rows[0];
    }

    await client.query('COMMIT');
    return res.status(statusCode).json({
      class_id: assignment.class_id,
      subject_id: assignment.subject_id,
      class_subject: assignment,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    return handlePgError(res, err);
  } finally {
    client.release();
  }
});


export default router;
