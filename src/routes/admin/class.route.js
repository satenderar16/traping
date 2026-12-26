import { Router } from 'express';
import { pool } from '../../config/db.js';

const router = Router();

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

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
        COUNT(DISTINCT s.id) FILTER (WHERE s.id IS NOT NULL)::int AS subject_count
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
    return res.status(500).json({ error: err.message });
  }
});

// GET /admin/classes/:id — Details for a single active class, its subjects, and fees
router.get('/:id', async (req, res) => {
  const { id } = req.params;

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
    return res.status(500).json({ error: err.message });
  }
});

// POST /admin/classes — Create a class
router.post('/', async (req, res) => {
  const { name } = req.body;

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
    return res.status(500).json({ error: err.message });
  }
});

// PUT /admin/classes/:id — Full update of an active class
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const { name } = req.body;

  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'name is required for PUT' });
  }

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
    return res.status(500).json({ error: err.message });
  }
});

// PATCH /admin/classes/:id — Partial update of an active class
router.patch('/:id', async (req, res) => {
  const { id } = req.params;
  const hasName = Object.prototype.hasOwnProperty.call(req.body, 'name');
  const { name } = req.body;

  if (!hasName) {
    return res.status(400).json({ error: 'Provide at least one field to update: name' });
  }

  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'name cannot be empty' });
  }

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
    return res.status(500).json({ error: err.message });
  }
});

export default router;