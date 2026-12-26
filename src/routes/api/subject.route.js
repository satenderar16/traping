import { Router } from 'express';
import { pool } from '../../config/db.js';

const router = Router();

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

// GET /api/subjects — List active subjects (supports ?search=... and ?class_id=...)
router.get('/', async (req, res) => {
  const search = cleanText(req.query.search);
  const classId = cleanText(req.query.class_id);

  try {
    const values = [];
    const conditions = ['sub.deleted_at IS NULL'];

    if (classId) {
      values.push(classId);
      conditions.push(
        `EXISTS (
          SELECT 1
          FROM public.class_subjects cs
          JOIN public.classes cl ON cl.id = cs.class_id AND cl.deleted_at IS NULL
          WHERE cs.subject_id = sub.id
            AND cs.class_id = $${values.length}
            AND cs.deleted_at IS NULL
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
            FROM public.class_subjects cs
            JOIN public.classes cl ON cl.id = cs.class_id AND cl.deleted_at IS NULL
            WHERE cs.subject_id = sub.id
              AND cs.deleted_at IS NULL
              AND cl.name ILIKE $${idx}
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
    return res.status(500).json({ error: err.message });
  }
});

// GET /api/subjects/:id — Details for a single active subject, its classes, and fees
router.get('/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const subjectRes = await pool.query(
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
      [id]
    );

    if (subjectRes.rows.length === 0) {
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

    const subject = subjectRes.rows[0];
    return res.json({
      id: subject.id,
      subject,
      fees: feesRes.rows,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;