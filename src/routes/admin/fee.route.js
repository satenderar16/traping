import { Router } from 'express';
import { pool } from '../../config/db.js';
import { isValidUuid } from '../../config/constants.js';
// TODO this fee is subject related fee not related with receipts and money
const router = Router();

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isValidAmount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function parseAcademicYearId(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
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
      error: 'A fee record with that subject, class, medium, and academic year already exists',
    });
  }
  if (err?.code === '23503') {
    return res.status(400).json({
      error: 'Referenced subject, class, or academic year does not exist',
    });
  }
  return res.status(500).json({ error: err?.message || 'Internal server error' });
}

// GET /admin/fees — List active fees (supports ?subject_id=, ?class_id=, ?academic_year_id=, ?medium=, ?search=)
router.get('/', async (req, res) => {
  const subjectId = cleanText(req.query.subject_id);
  const classId = cleanText(req.query.class_id);
  const rawAcademicYearId = cleanText(req.query.academic_year_id);
  const medium = cleanText(req.query.medium);
  const search = cleanText(req.query.search);

  if (subjectId && !isValidUuid(subjectId)) {
    return res.status(400).json({ error: 'Invalid subject_id UUID' });
  }
  if (classId && !isValidUuid(classId)) {
    return res.status(400).json({ error: 'Invalid class_id UUID' });
  }

  let academicYearId = null;
  if (rawAcademicYearId) {
    academicYearId = parseAcademicYearId(rawAcademicYearId);
    if (academicYearId === null) {
      return res.status(400).json({
        error: 'Invalid academic_year_id integer (e.g. 2627, 2728)',
      });
    }
  }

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
    if (academicYearId !== null) {
      values.push(academicYearId);
      conditions.push(`f.academic_year_id = $${values.length}::int`);
    }
    if (medium) {
      values.push(medium);
      conditions.push(`f.medium ILIKE $${values.length}`);
    }
    if (search) {
      values.push(`%${search}%`);
      const idx = values.length;
      conditions.push(
        `(sub.name ILIKE $${idx} OR cl.name ILIKE $${idx} OR ay.year::text ILIKE $${idx} OR f.academic_year_id::text ILIKE $${idx} OR f.medium::text ILIKE $${idx})`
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

    return res.json({"data":rows});
  } catch (err) {
    return handlePgError(res, err);
  }
});

// GET /admin/fees/:id — Details for a single active fee record
router.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'Invalid fee id UUID' });
  }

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
    return handlePgError(res, err);
  }
});

// POST /admin/fees — Create or upsert a subject + class fee record
router.post('/', async (req, res) => {
  const body = req.body ?? {};
  const { subject_id, class_id, medium, amount, academic_year_id } = body;
  const cleanedMedium = cleanText(medium);

  if (!subject_id || !class_id || !cleanedMedium || !isValidAmount(amount)) {
    return res.status(400).json({
      error:
        'subject_id, class_id, medium, non-negative numeric amount, and academic_year_id are required',
    });
  }

  if (!isValidUuid(subject_id) || !isValidUuid(class_id)) {
    return res.status(400).json({
      error: 'subject_id and class_id must be valid UUIDs',
    });
  }

  const parsedAcademicYearId = parseAcademicYearId(academic_year_id);
  if (parsedAcademicYearId === null) {
    return res.status(400).json({
      error: 'academic_year_id must be a positive integer (e.g. 2627, 2728)',
    });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Match existing row regardless of soft-delete so we revive/update instead of hitting 23505
    const existingRes = await client.query(
      `
      SELECT id
      FROM public.fees
      WHERE subject_id = $1
        AND class_id = $2
        AND  medium = LOWER($3)::medium_type
        AND academic_year_id = $4::int
      ORDER BY deleted_at NULLS FIRST, id ASC
      LIMIT 1
      FOR UPDATE;
      `,
      [subject_id, class_id, cleanedMedium, parsedAcademicYearId]
    );

    let saved;
    let statusCode = 201;

    if (existingRes.rows.length > 0) {
      const existingId = existingRes.rows[0].id;
      const updateRes = await client.query(
        `
        UPDATE public.fees
        SET medium = $1,
            amount = $2,
            deleted_at = NULL
        WHERE id = $3
        RETURNING id, subject_id, class_id, medium, amount, academic_year_id, deleted_at;
        `,
        [cleanedMedium, amount, existingId]
      );
      saved = updateRes.rows[0];
      statusCode = 200;
    } else {
      const insertRes = await client.query(
        `
        INSERT INTO public.fees (subject_id, class_id, medium, amount, academic_year_id)
        VALUES ($1, $2, $3, $4, $5::int)
        RETURNING id, subject_id, class_id, medium, amount, academic_year_id, deleted_at;
        `,
        [subject_id, class_id, cleanedMedium, amount, parsedAcademicYearId]
      );
      saved = insertRes.rows[0];
    }

    await client.query('COMMIT');

    return res.status(statusCode).json({
      id: saved.id,
      fee: saved,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    return handlePgError(res, err);
  } finally {
    client.release();
  }
});


// PUT /admin/fees/:id — Full update of an active fee record
// router.put('/:id', async (req, res) => {
//   const { id } = req.params;
//   if (!isValidUuid(id)) {
//     return res.status(400).json({ error: 'Invalid fee id UUID' });
//   }

//   const body = req.body ?? {};
//   const { subject_id, class_id, medium, amount, academic_year_id } = body;
//   const cleanedMedium = cleanText(medium);

//   if (!subject_id || !class_id || !cleanedMedium || !isValidAmount(amount)) {
//     return res.status(400).json({
//       error:
//         'subject_id, class_id, medium, non-negative numeric amount, and academic_year_id are required for PUT',
//     });
//   }

//   if (!isValidUuid(subject_id) || !isValidUuid(class_id)) {
//     return res.status(400).json({
//       error: 'subject_id and class_id must be valid UUIDs',
//     });
//   }

//   const parsedAcademicYearId = parseAcademicYearId(academic_year_id);
//   if (parsedAcademicYearId === null) {
//     return res.status(400).json({
//       error: 'academic_year_id must be a positive integer (e.g. 2627, 2728)',
//     });
//   }

//   try {
//     const { rows } = await pool.query(
//       `
//       UPDATE public.fees
//       SET subject_id = $1,
//           class_id = $2,
//           medium = $3,
//           amount = $4,
//           academic_year_id = $5::int
//       WHERE id = $6
//         AND deleted_at IS NULL
//       RETURNING id, subject_id, class_id, medium, amount, academic_year_id, deleted_at;
//       `,
//       [subject_id, class_id, cleanedMedium, amount, parsedAcademicYearId, id]
//     );

//     if (rows.length === 0) {
//       return res.status(404).json({ error: 'Active fee record not found' });
//     }

//     return res.json({
//       id: rows[0].id,
//       fee: rows[0],
//     });
//   } catch (err) {
//     return handlePgError(res, err);
//   }
// });

// PATCH /admin/fees/:id — Partial update of an active fee record


router.patch('/:id', async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'Invalid fee id UUID' });
  }

  const body = req.body ?? {};
  const { subject_id, class_id, medium, amount, academic_year_id } = body;

  const hasSubjectId = Object.prototype.hasOwnProperty.call(body, 'subject_id');
  const hasClassId = Object.prototype.hasOwnProperty.call(body, 'class_id');
  const hasMedium = Object.prototype.hasOwnProperty.call(body, 'medium');
  const hasAmount = Object.prototype.hasOwnProperty.call(body, 'amount');
  const hasAcademicYearId = Object.prototype.hasOwnProperty.call(body, 'academic_year_id');

  if (!hasSubjectId && !hasClassId && !hasMedium && !hasAmount && !hasAcademicYearId) {
    return res.status(400).json({
      error: 'Provide at least one of: subject_id, class_id, medium, amount, academic_year_id',
    });
  }

  if (hasSubjectId && (!subject_id || !isValidUuid(subject_id))) {
    return res.status(400).json({ error: 'subject_id must be a valid UUID' });
  }
  if (hasClassId && (!class_id || !isValidUuid(class_id))) {
    return res.status(400).json({ error: 'class_id must be a valid UUID' });
  }
  if (hasMedium && !cleanText(medium)) {
    return res.status(400).json({ error: 'medium cannot be empty' });
  }
  if (hasAmount && !isValidAmount(amount)) {
    return res.status(400).json({ error: 'amount must be a non-negative number' });
  }

  let parsedAcademicYearId = null;
  if (hasAcademicYearId) {
    parsedAcademicYearId = parseAcademicYearId(academic_year_id);
    if (parsedAcademicYearId === null) {
      return res.status(400).json({
        error: 'academic_year_id must be a positive integer (e.g. 2627, 2728)',
      });
    }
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
    values.push(parsedAcademicYearId);
    updates.push(`academic_year_id = $${values.length}::int`);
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
    return handlePgError(res, err);
  }
});

export default router;
