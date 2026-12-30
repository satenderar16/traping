import { Router } from 'express';
import { pool } from '../../config/db.js';
//TODO: we will update this after v0 as this endpoint can be replace by the supabase console. 
// it will reduce UI over creation and endpoint overhead at this stage of project
const router = Router();

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseYearId(rawId) {
  if (typeof rawId === 'number') {
    return Number.isInteger(rawId) && rawId > 0 ? rawId : null;
  }
  if (typeof rawId === 'string') {
    const trimmed = rawId.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function handlePgError(res, err) {
  if (err?.code === '22P02') {
    return res.status(400).json({ error: 'Invalid input syntax' });
  }
  if (err?.code === '23505') {
    return res.status(409).json({
      error: 'An academic year with that id or label already exists',
    });
  }
  if (err?.code === '23503') {
    return res.status(400).json({
      error: 'Referenced academic year is in use or invalid',
    });
  }
  return res.status(500).json({ error: err?.message || 'Internal server error' });
}



// GET /admin/academic-years — List active academic years (supports ?search=... ?format=dropdown)
router.get('/', async (req, res) => {
  const search = cleanText(req.query.search);
const isDropdown = req.query.format === 'dropdown';

  try {
    const values = [];
    let searchClause = '';
    if (isDropdown ) {
      const { rows } = await pool.query(
        `
        SELECT id, year
        FROM public.academic_year
        WHERE deleted_at IS NULL
        ORDER BY id DESC;
        `
      );
      return res.json(rows);
    }

    if (search) {
      values.push(`%${search}%`);
      searchClause = `AND (ay.year ILIKE $1 OR ay.id::text ILIKE $1)`;
    }

    const { rows } = await pool.query(
      `
      SELECT
        ay.id,
        ay.year,
        ay.deleted_at,
        COUNT(DISTINCT say.id)::int AS enrolled_students_count
      FROM public.academic_year ay
      LEFT JOIN public.students_in_academic_year say
        ON say.academic_year_id = ay.id
       AND say.deleted_at IS NULL
      WHERE ay.deleted_at IS NULL
        ${searchClause}
      GROUP BY ay.id, ay.year, ay.deleted_at
      ORDER BY ay.id DESC;
      `,
      values
    );

    return res.json(rows);
  } catch (err) {
    return handlePgError(res, err);
  }
});

// GET /admin/academic-years/:id — Details for one active academic year
router.get('/:id', async (req, res) => {
  const yearId = parseYearId(req.params.id);

  if (!yearId) {
    return res.status(400).json({ error: 'Valid positive integer id is required in URL' });
  }

  try {
    const yearRes = await pool.query(
      `
      SELECT id, year, deleted_at
      FROM public.academic_year
      WHERE id = $1
        AND deleted_at IS NULL;
      `,
      [yearId]
    );

    if (yearRes.rows.length === 0) {
      return res.status(404).json({ error: 'Active academic year not found' });
    }

    const [enrollmentsRes, feesRes] = await Promise.all([
      pool.query(
        `
        SELECT
          say.id AS student_academic_year_id,
          say.student_id,
          s.name AS student_name,
          s.father_name,
          say.status,
          say.last_updated
        FROM public.students_in_academic_year say
        INNER JOIN public.students s
          ON s.id = say.student_id
         AND s.deleted_at IS NULL
        WHERE say.academic_year_id = $1
          AND say.deleted_at IS NULL
        ORDER BY s.name ASC;
        `,
        [yearId]
      ),
      pool.query(
        `
        SELECT
          f.id,
          f.subject_id,
          sub.name AS subject_name,
          f.class_id,
          cl.name AS class_name,
          f.medium,
          f.amount
        FROM public.fees f
        LEFT JOIN public.subjects sub
          ON sub.id = f.subject_id
         AND sub.deleted_at IS NULL
        LEFT JOIN public.classes cl
          ON cl.id = f.class_id
         AND cl.deleted_at IS NULL
        WHERE f.academic_year_id = $1
          AND f.deleted_at IS NULL
        ORDER BY cl.name ASC NULLS LAST, sub.name ASC NULLS LAST, f.medium ASC;
        `,
        [yearId]
      ),
    ]);

    const academicYear = yearRes.rows[0];
    return res.json({
      id: academicYear.id,
      academic_year: academicYear,
      enrollments: enrollmentsRes.rows,
      fees: feesRes.rows,
    });
  } catch (err) {
    return handlePgError(res, err);
  }
});

// POST /admin/academic-years — Create or restore an academic year
router.post('/', async (req, res) => {
  const body = req.body ?? {};
  const yearId = parseYearId(body.id);
  const cleanedYear = cleanText(body.year);

  if (!yearId || !cleanedYear) {
    return res.status(400).json({
      error: 'Positive integer id (e.g. 2627) and non-empty year are required',
    });
  }

  try {
    const { rows } = await pool.query(
      `
      INSERT INTO public.academic_year (id, year)
      VALUES ($1::int, $2)
      ON CONFLICT (id) DO UPDATE
        SET year = EXCLUDED.year,
            deleted_at = NULL
      RETURNING id, year, deleted_at, (xmax = 0) AS inserted;
      `,
      [yearId, cleanedYear]
    );

    const { inserted, ...academicYear } = rows[0];
    return res.status(inserted ? 201 : 200).json({
      id: academicYear.id,
      academic_year: academicYear,
    });
  } catch (err) {
    return handlePgError(res, err);
  }
});

// PUT /admin/academic-years/:id — Full update of an active academic year
router.put('/:id', async (req, res) => {
  const yearId = parseYearId(req.params.id);
  const body = req.body ?? {};
  const cleanedYear = cleanText(body.year);

  if (!yearId) {
    return res.status(400).json({ error: 'Valid positive integer id is required in URL' });
  }
  if (!cleanedYear) {
    return res.status(400).json({ error: 'year is required for PUT' });
  }

  try {
    const { rows } = await pool.query(
      `
      UPDATE public.academic_year
      SET year = $1
      WHERE id = $2::int
        AND deleted_at IS NULL
      RETURNING id, year, deleted_at;
      `,
      [cleanedYear, yearId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Active academic year not found' });
    }

    return res.json({
      id: rows[0].id,
      academic_year: rows[0],
    });
  } catch (err) {
    return handlePgError(res, err);
  }
});

// PATCH /admin/academic-years/:id — Partial update of an active academic year
router.patch('/:id', async (req, res) => {
  const yearId = parseYearId(req.params.id);
  const body = req.body ?? {};
  const hasYear = Object.prototype.hasOwnProperty.call(body, 'year');
  const cleanedYear = cleanText(body.year);

  if (!yearId) {
    return res.status(400).json({ error: 'Valid positive integer id is required in URL' });
  }
  if (!hasYear) {
    return res.status(400).json({ error: 'Provide at least one field to update: year' });
  }
  if (!cleanedYear) {
    return res.status(400).json({ error: 'year cannot be empty' });
  }

  try {
    const { rows } = await pool.query(
      `
      UPDATE public.academic_year
      SET year = $1
      WHERE id = $2::int
        AND deleted_at IS NULL
      RETURNING id, year, deleted_at;
      `,
      [cleanedYear, yearId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Active academic year not found' });
    }

    return res.json({
      id: rows[0].id,
      academic_year: rows[0],
    });
  } catch (err) {
    return handlePgError(res, err);
  }
});

export default router;