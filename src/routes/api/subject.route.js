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


export default router;