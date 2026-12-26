import { Router } from 'express';
import { pool } from '../../config/db.js';

const router = Router();

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_BATCHES = new Set(['i', 'ii', 'iii']);
const DEFAULT_CYCLE_DAYS = 30;
const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parsePositiveInt(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseBoundedInt(value, fallback, max = Infinity) {
  if (value === undefined || String(value).trim() === '') {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > max) {
    return null;
  }
  return parsed;
}

function parseBoolFlag(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return false;
  }
  const normalized = String(value).trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

// GET /api/fees — List active fees (supports ?subject_id=, ?class_id=, ?academic_year_id=, ?medium=, ?search=, ?page=, ?limit=)
router.get('/', async (req, res) => {
  const subjectId = cleanText(req.query.subject_id);
  const classId = cleanText(req.query.class_id);
  const academicYearId = cleanText(req.query.academic_year_id);
  const medium = cleanText(req.query.medium);
  const search = cleanText(req.query.search);

  const page = parseBoundedInt(req.query.page, DEFAULT_PAGE);
  const limit = parseBoundedInt(req.query.limit, DEFAULT_LIMIT, MAX_LIMIT);

  if (!page) {
    return res.status(400).json({ error: 'page must be a positive integer' });
  }
  if (!limit) {
    return res.status(400).json({
      error: `limit must be a positive integer between 1 and ${MAX_LIMIT}`,
    });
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

    const offset = (page - 1) * limit;
    values.push(limit, offset);
    const limitIdx = values.length - 1;
    const offsetIdx = values.length;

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
        f.deleted_at,
        COUNT(*) OVER()::int AS total_count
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
      ORDER BY ay.id DESC NULLS LAST, cl.name ASC NULLS LAST, sub.name ASC NULLS LAST, f.medium ASC
      LIMIT $${limitIdx}
      OFFSET $${offsetIdx};
      `,
      values
    );

    const total = rows.length > 0 ? rows[0].total_count : 0;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    const fees = rows.map(({ total_count, ...fee }) => fee);

    return res.json({
      page,
      limit,
      count: fees.length,
      total,
      total_pages: totalPages,
      has_next: page < totalPages,
      has_prev: page > 1,
      filters: {
        subject_id: subjectId,
        class_id: classId,
        academic_year_id: academicYearId,
        medium,
        search,
      },
      fees,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// GET /api/fees/:id — Details for a single active fee record
router.get('/:id', async (req, res, next) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return next();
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
    return res.status(500).json({ error: err.message });
  }
});

// GET /api/fees/:academic_year_id — Upcoming dues (within 7d), overdues & balance based on last_updated
router.get('/:academic_year_id', async (req, res) => {
  const academicYearId = parsePositiveInt(req.params.academic_year_id);
  if (!academicYearId) {
    return res.status(400).json({
      error: 'Valid positive integer academic_year_id path parameter is required',
    });
  }

  const {
    class: classFilterRaw,
    class_id: classIdQuery,
    subject: subjectFilterRaw,
    subject_id: subjectIdQuery,
    batch: batchRaw,
    upcoming: upcomingRaw,
    overdues: overduesRaw,
    overdue: overdueAliasRaw,
    balanced: balancedRaw,
    cycle_days: cycleDaysRaw,
    page: pageRaw,
    limit: limitRaw,
  } = req.query ?? {};

  const classFilter = cleanText(classFilterRaw ?? classIdQuery);
  const subjectFilter = cleanText(subjectFilterRaw ?? subjectIdQuery);
  const batchFilter = cleanText(batchRaw)?.toLowerCase() ?? null;

  const wantUpcoming = parseBoolFlag(upcomingRaw);
  const wantOverdues = parseBoolFlag(overduesRaw) || parseBoolFlag(overdueAliasRaw);
  const wantBalanced = parseBoolFlag(balancedRaw);

  const cycleDays =
    cycleDaysRaw === undefined || String(cycleDaysRaw).trim() === ''
      ? DEFAULT_CYCLE_DAYS
      : parsePositiveInt(cycleDaysRaw);
  const page = parseBoundedInt(pageRaw, DEFAULT_PAGE);
  const limit = parseBoundedInt(limitRaw, DEFAULT_LIMIT, MAX_LIMIT);

  if (batchFilter && !ALLOWED_BATCHES.has(batchFilter)) {
    return res.status(400).json({
      error: `Invalid batch "${batchRaw}". Allowed values: i, ii, iii`,
    });
  }
  if (!cycleDays || cycleDays > 365) {
    return res.status(400).json({
      error: 'cycle days must be a positive integer between 1 and 365',
    });
  }
  if (!page) {
    return res.status(400).json({ error: 'page must be a positive integer' });
  }
  if (!limit) {
    return res.status(400).json({
      error: `limit must be a positive integer between 1 and ${MAX_LIMIT}`,
    });
  }

  const params = [academicYearId, cycleDays];
  const enrollmentConditions = [
    'say.academic_year_id = $1',
    'say.deleted_at IS NULL',
    's.deleted_at IS NULL',
  ];

  // Filter by class (UUID or class name)
  if (classFilter) {
    params.push(classFilter);
    const idx = params.length;
    if (UUID_REGEX.test(classFilter)) {
      enrollmentConditions.push(`
        EXISTS (
          SELECT 1
          FROM public.passed p
          WHERE p.student_academic_year_id = say.id
            AND p.deleted_at IS NULL
            AND p.class_id = $${idx}::uuid
        )
      `);
    } else {
      enrollmentConditions.push(`
        EXISTS (
          SELECT 1
          FROM public.passed p
          INNER JOIN public.classes cl
            ON cl.id = p.class_id
           AND cl.deleted_at IS NULL
          WHERE p.student_academic_year_id = say.id
            AND p.deleted_at IS NULL
            AND LOWER(cl.name) = LOWER($${idx})
        )
      `);
    }
  }

  // Filter by batch in passed
  if (batchFilter) {
    params.push(batchFilter);
    const idx = params.length;
    enrollmentConditions.push(`
      EXISTS (
        SELECT 1
        FROM public.passed p
        WHERE p.student_academic_year_id = say.id
          AND p.deleted_at IS NULL
          AND p.batch = $${idx}::public.batch_type
      )
    `);
  }

  // Filter by subject (UUID or subject name)
  if (subjectFilter) {
    params.push(subjectFilter);
    const idx = params.length;
    if (UUID_REGEX.test(subjectFilter)) {
      enrollmentConditions.push(`
        EXISTS (
          SELECT 1
          FROM public.studies st
          WHERE st.student_academic_year_id = say.id
            AND st.deleted_at IS NULL
            AND st.subject_id = $${idx}::uuid
        )
      `);
    } else {
      enrollmentConditions.push(`
        EXISTS (
          SELECT 1
          FROM public.studies st
          INNER JOIN public.subjects sub
            ON sub.id = st.subject_id
           AND sub.deleted_at IS NULL
          WHERE st.student_academic_year_id = say.id
            AND st.deleted_at IS NULL
            AND LOWER(sub.name) = LOWER($${idx})
        )
      `);
    }
  }

  // Due / balance status predicates evaluated on computed next_due_at & remaining_balance
  const flagPredicates = [];
  if (wantUpcoming) {
    flagPredicates.push(`(f.next_due_at >= NOW() AND f.next_due_at <= NOW() + INTERVAL '7 days')`);
  }
  if (wantOverdues) {
    flagPredicates.push(`(f.next_due_at < NOW())`);
  }
  if (wantBalanced) {
    flagPredicates.push(`(f.remaining_balance > 0)`);
  }

  const dueCondition =
    flagPredicates.length > 0
      ? `(${flagPredicates.join(' OR ')})`
      : `(
          (f.next_due_at >= NOW() AND f.next_due_at <= NOW() + INTERVAL '7 days')
          OR f.next_due_at < NOW()
          OR f.remaining_balance > 0
        )`;

  const offset = (page - 1) * limit;
  params.push(limit, offset);
  const limitIdx = params.length - 1;
  const offsetIdx = params.length;

  try {
    const { rows } = await pool.query(
      `
      WITH paid_per_enrollment AS (
        SELECT
          fr.student_academic_year_id,
          COALESCE(SUM(DISTINCT r.amount_paid), 0)::numeric AS total_paid
        FROM public.fee_receipt fr
        INNER JOIN public.receipts r
          ON r.id = fr.receipt_id
         AND r.deleted_at IS NULL
        WHERE fr.deleted_at IS NULL
        GROUP BY fr.student_academic_year_id
      ),
      studies_per_enrollment AS (
        SELECT
          st.student_academic_year_id,
          COALESCE(SUM(st.amount_decided), 0)::numeric AS total_decided,
          COALESCE(
            JSON_AGG(
              JSON_BUILD_OBJECT(
                'studies_id', st.id,
                'subject_id', st.subject_id,
                'subject_name', sub.name,
                'medium', st.medium,
                'status', st.status,
                'amount_decided', st.amount_decided,
                'last_updated', st.last_updated
              )
              ORDER BY sub.name ASC NULLS LAST
            ) FILTER (WHERE st.id IS NOT NULL),
            '[]'::json
          ) AS subjects
        FROM public.studies st
        LEFT JOIN public.subjects sub
          ON sub.id = st.subject_id
         AND sub.deleted_at IS NULL
        WHERE st.deleted_at IS NULL
        GROUP BY st.student_academic_year_id
      ),
      passed_per_enrollment AS (
        SELECT
          p.student_academic_year_id,
          COALESCE(
            JSON_AGG(
              JSON_BUILD_OBJECT(
                'passed_id', p.id,
                'class_id', p.class_id,
                'class_name', cl.name,
                'batch', p.batch,
                'medium', p.medium,
                'doa', p.doa,
                'doc', p.doc,
                'note', p.note
              )
              ORDER BY p.doa ASC NULLS LAST, cl.name ASC NULLS LAST
            ) FILTER (WHERE p.id IS NOT NULL),
            '[]'::json
          ) AS classes
        FROM public.passed p
        LEFT JOIN public.classes cl
          ON cl.id = p.class_id
         AND cl.deleted_at IS NULL
        WHERE p.deleted_at IS NULL
        GROUP BY p.student_academic_year_id
      ),
      computed_fees AS (
        SELECT
          s.id AS student_id,
          s.name AS student_name,
          s.father_name,
          say.id AS student_academic_year_id,
          say.academic_year_id,
          ay.year AS academic_year,
          say.status AS enrollment_status,
          say.last_updated,
          (say.last_updated + MAKE_INTERVAL(days => $2::int)) AS next_due_at,
          ROUND(EXTRACT(EPOCH FROM ((say.last_updated + MAKE_INTERVAL(days => $2::int)) - NOW())) / 86400.0, 1) AS days_until_due,
          COALESCE(st.total_decided, 0)::numeric AS total_amount_decided,
          COALESCE(pd.total_paid, 0)::numeric AS total_amount_paid,
          ROUND((COALESCE(st.total_decided, 0) - COALESCE(pd.total_paid, 0))::numeric, 2) AS remaining_balance,
          ((say.last_updated + MAKE_INTERVAL(days => $2::int)) < NOW()) AS is_overdue,
          (
            (say.last_updated + MAKE_INTERVAL(days => $2::int)) >= NOW()
            AND (say.last_updated + MAKE_INTERVAL(days => $2::int)) <= NOW() + INTERVAL '7 days'
          ) AS is_upcoming_week,
          ((COALESCE(st.total_decided, 0) - COALESCE(pd.total_paid, 0)) > 0) AS has_balance,
          COALESCE(ps.classes, '[]'::json) AS classes,
          COALESCE(st.subjects, '[]'::json) AS subjects
        FROM public.students_in_academic_year say
        INNER JOIN public.students s
          ON s.id = say.student_id
        LEFT JOIN public.academic_year ay
          ON ay.id = say.academic_year_id
         AND ay.deleted_at IS NULL
        LEFT JOIN paid_per_enrollment pd
          ON pd.student_academic_year_id = say.id
        LEFT JOIN studies_per_enrollment st
          ON st.student_academic_year_id = say.id
        LEFT JOIN passed_per_enrollment ps
          ON ps.student_academic_year_id = say.id
        WHERE ${enrollmentConditions.join(' AND ')}
      )
      SELECT
        f.*,
        COUNT(*) OVER()::int AS total_count
      FROM computed_fees f
      WHERE ${dueCondition}
      ORDER BY f.next_due_at ASC, f.student_name ASC
      LIMIT $${limitIdx}
      OFFSET $${offsetIdx};
      `,
      params
    );

    const total = rows.length > 0 ? rows[0].total_count : 0;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    const students = rows.map((row) => ({
      student_id: row.student_id,
      name: row.student_name,
      father_name: row.father_name,
      student_academic_year_id: row.student_academic_year_id,
      academic_year_id: row.academic_year_id,
      academic_year: row.academic_year,
      enrollment_status: row.enrollment_status,
      last_updated: row.last_updated,
      next_due_at: row.next_due_at,
      days_until_due: Number(row.days_until_due),
      due_flags: {
        upcoming_within_week: Boolean(row.is_upcoming_week),
        overdue: Boolean(row.is_overdue),
        balanced: Boolean(row.has_balance),
      },
      fee_summary: {
        total_amount_decided: Number(row.total_amount_decided),
        total_amount_paid: Number(row.total_amount_paid),
        remaining_balance: Number(row.remaining_balance),
      },
      classes: row.classes,
      subjects: row.subjects,
    }));

    return res.json({
      page,
      limit,
      count: students.length,
      total,
      total_pages: totalPages,
      has_next: page < totalPages,
      has_prev: page > 1,
      filters: {
        academic_year_id: academicYearId,
        class: classFilter,
        subject: subjectFilter,
        batch: batchFilter,
        upcoming: wantUpcoming,
        overdues: wantOverdues,
        balanced: wantBalanced,
        cycle_days: cycleDays,
      },
      students,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;