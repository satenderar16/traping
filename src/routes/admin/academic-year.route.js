import { Router } from 'express';
import { pool } from '../../config/db.js';

const router = Router();

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseYearId(rawId) {
  const parsed = Number(rawId);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

// GET /admin/academic-years — List active academic years (supports ?search=...)
router.get('/', async (req, res) => {
  const search = cleanText(req.query.search);

  try {
    const values = [];
    let searchClause = '';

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
    return res.status(500).json({ error: err.message });
  }
});

// GET /admin/academic-years/:id — Details for one active academic year
router.get('/:id', async (req, res) => {
  const yearId = parseYearId(req.params.id);

  if (!yearId) {
    return res.status(400).json({ error: 'Valid integer id is required in URL' });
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
    return res.status(500).json({ error: err.message });
  }
});

// POST /admin/academic-years — Create or restore an academic year
router.post('/', async (req, res) => {
  const yearId = parseYearId(req.body.id);
  const cleanedYear = cleanText(req.body.year);

  if (!yearId || !cleanedYear) {
    return res.status(400).json({
      error: 'Positive integer id and non-empty year are required',
    });
  }

  try {
    const { rows } = await pool.query(
      `
      INSERT INTO public.academic_year (id, year)
      VALUES ($1, $2)
      ON CONFLICT (id) DO UPDATE
        SET year = EXCLUDED.year,
            deleted_at = NULL
      RETURNING id, year, deleted_at;
      `,
      [yearId, cleanedYear]
    );

    const created = rows[0];
    return res.status(201).json({
      id: created.id,
      academic_year: created,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// PUT /admin/academic-years/:id — Full update of an active academic year
router.put('/:id', async (req, res) => {
  const yearId = parseYearId(req.params.id);
  const cleanedYear = cleanText(req.body.year);

  if (!yearId) {
    return res.status(400).json({ error: 'Valid integer id is required in URL' });
  }
  if (!cleanedYear) {
    return res.status(400).json({ error: 'year is required for PUT' });
  }

  try {
    const { rows } = await pool.query(
      `
      UPDATE public.academic_year
      SET year = $1
      WHERE id = $2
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
    return res.status(500).json({ error: err.message });
  }
});

// PATCH /admin/academic-years/:id — Partial update of an active academic year
router.patch('/:id', async (req, res) => {
  const yearId = parseYearId(req.params.id);
  const hasYear = Object.prototype.hasOwnProperty.call(req.body, 'year');
  const cleanedYear = cleanText(req.body.year);

  if (!yearId) {
    return res.status(400).json({ error: 'Valid integer id is required in URL' });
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
      WHERE id = $2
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
    return res.status(500).json({ error: err.message });
  }
});

export default router;