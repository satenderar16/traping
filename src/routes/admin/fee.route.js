import { Router } from 'express';
import { pool } from '../../config/db.js';

const router = Router();

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isValidAmount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// GET /admin/fees — List active fees (supports ?subject_id=, ?class_id=, ?academic_year_id=, ?medium=, ?search=)
router.get('/', async (req, res) => {
  const subjectId = cleanText(req.query.subject_id);
  const classId = cleanText(req.query.class_id);
  const academicYearId = cleanText(req.query.academic_year_id);
  const medium = cleanText(req.query.medium);
  const search = cleanText(req.query.search);

  try {
    const values = [];
    const conditions = [
      'f.deleted_at IS NULL',
      '(f.subject_id IS NULL OR sub.deleted_at IS NULL)',
      '(f.class_id IS NULL OR cl.deleted_at IS NULL)',
      '(f.academic_year_id IS NULL OR ay.deleted_at IS NULL)',
    ];

    if (subjectId) {
      values.push(subjectId);
      conditions.push(`f.subject_id = $${values.length}`);
    }
    if (classId) {
      values.push(classId);
      conditions.push(`f.class_id = $${values.length}`);
    }
    if (academicYearId) {
      values.push(academicYearId);
      conditions.push(`f.academic_year_id = $${values.length}`);
    }
    if (medium) {
      values.push(medium);
      conditions.push(`f.medium ILIKE $${values.length}`);
    }
    if (search) {
      values.push(`%${search}%`);
      const idx = values.length;
      conditions.push(
        `(sub.name ILIKE $${idx} OR cl.name ILIKE $${idx} OR ay.year ILIKE $${idx} OR f.medium::text ILIKE $${idx})`
      );
    }

    const { rows } = await pool.query(
      `
      SELECT
        f.id,
        f.subject_id,
        sub.name AS subject_name,
        f.class_id,
        cl.name AS class_name,
        f.medium,
        f.amount,
        f.academic_year_id,
        ay.year AS academic_year,
        f.deleted_at
      FROM public.fees f
      LEFT JOIN public.subjects sub
        ON sub.id = f.subject_id
       AND sub.deleted_at IS NULL
      LEFT JOIN public.classes cl
        ON cl.id = f.class_id
       AND cl.deleted_at IS NULL
      LEFT JOIN public.academic_year ay
        ON ay.id = f.academic_year_id
       AND ay.deleted_at IS NULL
      WHERE ${conditions.join(' AND ')}
      ORDER BY ay.id DESC NULLS LAST, cl.name ASC NULLS LAST, sub.name ASC NULLS LAST, f.medium ASC;
      `,
      values
    );

    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// GET /admin/fees/:id — Details for a single active fee record
router.get('/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const { rows } = await pool.query(
      `
      SELECT
        f.id,
        f.subject_id,
        sub.name AS subject_name,
        sub.about AS subject_about,
        f.class_id,
        cl.name AS class_name,
        f.medium,
        f.amount,
        f.academic_year_id,
        ay.year AS academic_year,
        f.deleted_at
      FROM public.fees f
      LEFT JOIN public.subjects sub
        ON sub.id = f.subject_id
       AND sub.deleted_at IS NULL
      LEFT JOIN public.classes cl
        ON cl.id = f.class_id
       AND cl.deleted_at IS NULL
      LEFT JOIN public.academic_year ay
        ON ay.id = f.academic_year_id
       AND ay.deleted_at IS NULL
      WHERE f.id = $1
        AND f.deleted_at IS NULL;
      `,
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Active fee record not found' });
    }

    const fee = rows[0];
    return res.json({
      id: fee.id,
      fee,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// POST /admin/fees — Create or upsert a subject + class fee record
router.post('/', async (req, res) => {
  const { subject_id, class_id, medium, amount, academic_year_id } = req.body;
  const cleanedMedium = cleanText(medium);

  if (
    !subject_id ||
    !class_id ||
    !cleanedMedium ||
    !isValidAmount(amount) ||
    !academic_year_id
  ) {
    return res.status(400).json({
      error:
        'subject_id, class_id, medium, non-negative numeric amount, and academic_year_id are required',
    });
  }

  try {
    const { rows } = await pool.query(
      `
      INSERT INTO public.fees (subject_id, class_id, medium, amount, academic_year_id)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (subject_id, class_id, medium, academic_year_id) DO UPDATE
        SET amount = EXCLUDED.amount,
            deleted_at = NULL
      RETURNING id, subject_id, class_id, medium, amount, academic_year_id, deleted_at;
      `,
      [subject_id, class_id, cleanedMedium, amount, academic_year_id]
    );

    const created = rows[0];
    return res.status(201).json({
      id: created.id,
      fee: created,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// PUT /admin/fees/:id — Full update of an active fee record
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const { subject_id, class_id, medium, amount, academic_year_id } = req.body;
  const cleanedMedium = cleanText(medium);

  if (
    !subject_id ||
    !class_id ||
    !cleanedMedium ||
    !isValidAmount(amount) ||
    !academic_year_id
  ) {
    return res.status(400).json({
      error:
        'subject_id, class_id, medium, non-negative numeric amount, and academic_year_id are required for PUT',
    });
  }

  try {
    const { rows } = await pool.query(
      `
      UPDATE public.fees
      SET subject_id = $1,
          class_id = $2,
          medium = $3,
          amount = $4,
          academic_year_id = $5
      WHERE id = $6
        AND deleted_at IS NULL
      RETURNING id, subject_id, class_id, medium, amount, academic_year_id, deleted_at;
      `,
      [subject_id, class_id, cleanedMedium, amount, academic_year_id, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Active fee record not found' });
    }

    return res.json({
      id: rows[0].id,
      fee: rows[0],
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// PATCH /admin/fees/:id — Partial update of an active fee record
router.patch('/:id', async (req, res) => {
  const { id } = req.params;
  const { subject_id, class_id, medium, amount, academic_year_id } = req.body;

  const hasSubjectId = Object.prototype.hasOwnProperty.call(req.body, 'subject_id');
  const hasClassId = Object.prototype.hasOwnProperty.call(req.body, 'class_id');
  const hasMedium = Object.prototype.hasOwnProperty.call(req.body, 'medium');
  const hasAmount = Object.prototype.hasOwnProperty.call(req.body, 'amount');
  const hasAcademicYearId = Object.prototype.hasOwnProperty.call(req.body, 'academic_year_id');

  if (!hasSubjectId && !hasClassId && !hasMedium && !hasAmount && !hasAcademicYearId) {
    return res.status(400).json({
      error: 'Provide at least one of: subject_id, class_id, medium, amount, academic_year_id',
    });
  }

  if (hasSubjectId && !subject_id) {
    return res.status(400).json({ error: 'subject_id cannot be empty' });
  }
  if (hasClassId && !class_id) {
    return res.status(400).json({ error: 'class_id cannot be empty' });
  }
  if (hasMedium && !cleanText(medium)) {
    return res.status(400).json({ error: 'medium cannot be empty' });
  }
  if (hasAmount && !isValidAmount(amount)) {
    return res.status(400).json({ error: 'amount must be a non-negative number' });
  }
  if (hasAcademicYearId && !academic_year_id) {
    return res.status(400).json({ error: 'academic_year_id cannot be empty' });
  }

  const updates = [];
  const values = [];

  if (hasSubjectId) {
    values.push(subject_id);
    updates.push(`subject_id = $${values.length}`);
  }
  if (hasClassId) {
    values.push(class_id);
    updates.push(`class_id = $${values.length}`);
  }
  if (hasMedium) {
    values.push(cleanText(medium));
    updates.push(`medium = $${values.length}`);
  }
  if (hasAmount) {
    values.push(amount);
    updates.push(`amount = $${values.length}`);
  }
  if (hasAcademicYearId) {
    values.push(academic_year_id);
    updates.push(`academic_year_id = $${values.length}`);
  }

  values.push(id);

  try {
    const { rows } = await pool.query(
      `
      UPDATE public.fees
      SET ${updates.join(', ')}
      WHERE id = $${values.length}
        AND deleted_at IS NULL
      RETURNING id, subject_id, class_id, medium, amount, academic_year_id, deleted_at;
      `,
      values
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Active fee record not found' });
    }

    return res.json({
      id: rows[0].id,
      fee: rows[0],
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;