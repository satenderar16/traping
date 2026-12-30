import { Router } from 'express';
import { pool } from '../../config/db.js';
import { isValidUuid } from '../../config/constants.js';

const router = Router();
const TIME_REGEX = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseTime(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!TIME_REGEX.test(trimmed)) return undefined;
  return trimmed.length === 5 ? `${trimmed}:00` : trimmed;
}

function validateTimePair(startAt, endAt) {
  if (startAt === undefined || endAt === undefined) {
    return 'start_at and end_at must be valid clock times (HH:MM or HH:MM:SS)';
  }
  if ((startAt === null) !== (endAt === null)) {
    return 'start_at and end_at must both be provided or both be null';
  }
  if (startAt !== null && endAt !== null && endAt <= startAt) {
    return 'end_at must be later than start_at';
  }
  return null;
}

function handlePgError(res, err) {
  if (err?.code === '22P02' || err?.code === '22007') {
    return res.status(400).json({ error: 'Invalid input syntax' });
  }
  if (err?.code === '23505') {
    return res.status(409).json({ error: 'A batch with that name already exists' });
  }
  if (err?.code === '23503' || err?.code === '23514') {
    return res.status(400).json({ error: 'Invalid batch time range or reference' });
  }
  return res.status(500).json({ error: err?.message || 'Internal server error' });
}

// GET /admin/batch/dropdown — Lightweight list for dropdown menus
router.get('/dropdown', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `
      SELECT id, name
      FROM public.batch
      WHERE deleted_at IS NULL
      ORDER BY name ASC;
      `
    );

    return res.json(rows);
  } catch (err) {
    return handlePgError(res, err);
  }
});

// GET /admin/batch — List active batches (supports ?search=)
router.get('/', async (req, res) => {
  const search = cleanText(req.query.search);

  try {
    const values = [];
    let searchClause = '';

    if (search) {
      values.push(`%${search}%`);
      searchClause = `AND (name ILIKE $1 OR note ILIKE $1)`;
    }

    const { rows } = await pool.query(
      `
      SELECT id, name, start_at, end_at, note, deleted_at
      FROM public.batch
      WHERE deleted_at IS NULL
        ${searchClause}
      ORDER BY start_at ASC NULLS LAST, name ASC;
      `,
      values
    );

    return res.json(rows);
  } catch (err) {
    return handlePgError(res, err);
  }
});

// GET /admin/batch/:id — Details for one active batch
router.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'Invalid batch id UUID' });
  }

  try {
    const { rows } = await pool.query(
      `
      SELECT id, name, start_at, end_at, note, deleted_at
      FROM public.batch
      WHERE id = $1
        AND deleted_at IS NULL;
      `,
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Active batch not found' });
    }

    return res.json({ id: rows[0].id, batch: rows[0] });
  } catch (err) {
    return handlePgError(res, err);
  }
});

// POST /admin/batch — Create a batch
router.post('/', async (req, res) => {
  const body = req.body ?? {};
  const name = cleanText(body.name);
  const startAt = parseTime(body.start_at);
  const endAt = parseTime(body.end_at);
  const note = cleanText(body.note);

  if (!name) {
    return res.status(400).json({ error: 'name is required' });
  }

  const timeError = validateTimePair(startAt, endAt);
  if (timeError) {
    return res.status(400).json({ error: timeError });
  }

  try {
    const { rows } = await pool.query(
      `
      INSERT INTO public.batch (name, start_at, end_at, note)
      VALUES ($1, $2::time, $3::time, $4)
      RETURNING id, name, start_at, end_at, note, deleted_at;
      `,
      [name, startAt, endAt, note]
    );

    return res.status(201).json({ id: rows[0].id, batch: rows[0] });
  } catch (err) {
    return handlePgError(res, err);
  }
});

// PUT /admin/batch/:id — Strict full replacement of an active batch
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'Invalid batch id UUID' });
  }

  const body = req.body ?? {};
  const name = cleanText(body.name);
  const startAt = parseTime(body.start_at);
  const endAt = parseTime(body.end_at);
  const note = cleanText(body.note);

  if (!name) {
    return res.status(400).json({ error: 'name is required for PUT' });
  }

  const timeError = validateTimePair(startAt, endAt);
  if (timeError) {
    return res.status(400).json({ error: timeError });
  }

  try {
    const { rows } = await pool.query(
      `
      UPDATE public.batch
      SET name = $1,
          start_at = $2::time,
          end_at = $3::time,
          note = $4
      WHERE id = $5
        AND deleted_at IS NULL
      RETURNING id, name, start_at, end_at, note, deleted_at;
      `,
      [name, startAt, endAt, note, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Active batch not found' });
    }

    return res.json({ id: rows[0].id, batch: rows[0] });
  } catch (err) {
    return handlePgError(res, err);
  }
});

// PATCH /admin/batch/:id — Partial update of an active batch
router.patch('/:id', async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'Invalid batch id UUID' });
  }

  const body = req.body ?? {};
  const hasName = Object.prototype.hasOwnProperty.call(body, 'name');
  const hasStartAt = Object.prototype.hasOwnProperty.call(body, 'start_at');
  const hasEndAt = Object.prototype.hasOwnProperty.call(body, 'end_at');
  const hasNote = Object.prototype.hasOwnProperty.call(body, 'note');

  if (!hasName && !hasStartAt && !hasEndAt && !hasNote) {
    return res.status(400).json({
      error: 'Provide at least one of: name, start_at, end_at, note',
    });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const currentRes = await client.query(
      `
      SELECT id, name, start_at, end_at, note, deleted_at
      FROM public.batch
      WHERE id = $1
        AND deleted_at IS NULL
      FOR UPDATE;
      `,
      [id]
    );

    if (currentRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Active batch not found' });
    }

    const current = currentRes.rows[0];
    let nextName = current.name;
    let nextStartAt = current.start_at;
    let nextEndAt = current.end_at;
    let nextNote = current.note;

    if (hasName) {
      const cleanedName = cleanText(body.name);
      if (!cleanedName) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'name cannot be empty' });
      }
      nextName = cleanedName;
    }

    if (hasStartAt) {
      nextStartAt = parseTime(body.start_at);
    }

    if (hasEndAt) {
      nextEndAt = parseTime(body.end_at);
    }

    if (hasNote) {
      nextNote = cleanText(body.note);
    }

    const timeError = validateTimePair(nextStartAt, nextEndAt);
    if (timeError) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: timeError });
    }

    const { rows } = await client.query(
      `
      UPDATE public.batch
      SET name = $1,
          start_at = $2::time,
          end_at = $3::time,
          note = $4
      WHERE id = $5
        AND deleted_at IS NULL
      RETURNING id, name, start_at, end_at, note, deleted_at;
      `,
      [nextName, nextStartAt, nextEndAt, nextNote, id]
    );

    await client.query('COMMIT');
    return res.json({ id: rows[0].id, batch: rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    return handlePgError(res, err);
  } finally {
    client.release();
  }
});

// // DELETE /admin/batch/:id — Soft-delete an active batch
// router.delete('/:id', async (req, res) => {
//   const { id } = req.params;
//   if (!isValidUuid(id)) {
//     return res.status(400).json({ error: 'Invalid batch id UUID' });
//   }

//   try {
//     const { rows } = await pool.query(
//       `
//       UPDATE public.batch
//       SET deleted_at = NOW()
//       WHERE id = $1
//         AND deleted_at IS NULL
//       RETURNING id, deleted_at;
//       `,
//       [id]
//     );

//     if (rows.length === 0) {
//       return res.status(404).json({ error: 'Active batch not found' });
//     }

//     return res.json({
//       id: rows[0].id,
//       deleted: true,
//       deleted_at: rows[0].deleted_at,
//     });
//   } catch (err) {
//     return handlePgError(res, err);
//   }
// });

export default router;
