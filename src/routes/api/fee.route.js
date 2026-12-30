import { Router } from 'express';
import { pool } from '../../config/db.js';
import {
  UUID_REGEX,
  PAGINATION,
  isValidUuid,
  parsePagination,
} from '../../config/constants.js';

const router = Router();

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_UPCOMING_WINDOW = 7;

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parsePositiveInt(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseIsoDateOrToday(rawDate) {
  if (rawDate === undefined || rawDate === null || String(rawDate).trim() === '') {
    return new Date().toISOString().slice(0, 10);
  }
  const trimmed = String(rawDate).trim();
  if (!DATE_REGEX.test(trimmed)) return null;
  const parsed = new Date(`${trimmed}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== trimmed) {
    return null;
  }
  return trimmed;
}

function parseBalanceSide(rawSide) {
  if (!rawSide) return 'all';
  const normalized = String(rawSide).trim().toLowerCase();
  if (['positive', 'due', 'debit', '+'].includes(normalized)) return 'positive';
  if (['negative', 'advance', 'credit', '-'].includes(normalized)) return 'negative';
  if (['all', 'nonzero', 'any'].includes(normalized)) return 'all';
  return null;
}

function buildEnrollmentFilters(query, params) {
  const classFilter = cleanText(query.class ?? query.class_id);
  const subjectFilter = cleanText(query.subject ?? query.subject_id);
  const batchIdFilter = cleanText(query.batch_id);
  const mediumFilter = cleanText(query.medium)?.toLowerCase() ?? null;

  const conditions = [
    'say.academic_year_id = $1',
    'say.deleted_at IS NULL',
    's.deleted_at IS NULL',
  ];

  if (classFilter) {
    params.push(classFilter);
    const idx = params.length;
    if (isValidUuid(classFilter)) {
      conditions.push(`
        EXISTS (
          SELECT 1 FROM public.passed p
          WHERE p.student_academic_year_id = say.id
            AND p.deleted_at IS NULL
            AND p.class_id = $${idx}::uuid
        )
      `);
    } else {
      conditions.push(`
        EXISTS (
          SELECT 1 FROM public.passed p
          INNER JOIN public.classes cl ON cl.id = p.class_id AND cl.deleted_at IS NULL
          WHERE p.student_academic_year_id = say.id
            AND p.deleted_at IS NULL
            AND LOWER(cl.name) = LOWER($${idx})
        )
      `);
    }
  }

  if (batchIdFilter) {
    if (!isValidUuid(batchIdFilter)) {
      return { error: 'batch_id must be a valid UUID' };
    }
    params.push(batchIdFilter);
    const idx = params.length;
    conditions.push(`
      EXISTS (
        SELECT 1 FROM public.passed p
        WHERE p.student_academic_year_id = say.id
          AND p.deleted_at IS NULL
          AND p.batch_id = $${idx}::uuid
      )
    `);
  }

  if (subjectFilter) {
    params.push(subjectFilter);
    const idx = params.length;
    if (isValidUuid(subjectFilter)) {
      conditions.push(`
        EXISTS (
          SELECT 1 FROM public.studies st
          WHERE st.student_academic_year_id = say.id
            AND st.deleted_at IS NULL
            AND st.status = 'active'::public.status_type
            AND st.subject_id = $${idx}::uuid
        )
      `);
    } else {
      conditions.push(`
        EXISTS (
          SELECT 1 FROM public.studies st
          INNER JOIN public.subjects sub ON sub.id = st.subject_id AND sub.deleted_at IS NULL
          WHERE st.student_academic_year_id = say.id
            AND st.deleted_at IS NULL
            AND st.status = 'active'::public.status_type
            AND LOWER(sub.name) = LOWER($${idx})
        )
      `);
    }
  }

  if (mediumFilter) {
    params.push(mediumFilter);
    const idx = params.length;
    conditions.push(`
      EXISTS (
        SELECT 1 FROM public.studies st
        WHERE st.student_academic_year_id = say.id
          AND st.deleted_at IS NULL
          AND LOWER(st.medium::text) = $${idx}
      )
    `);
  }

  return {
    conditions,
    applied: {
      class: classFilter,
      subject: subjectFilter,
      batch_id: batchIdFilter,
      medium: mediumFilter,
    },
  };
}

// Shared CTE anchored to students_in_academic_year.last_updated (reset on reactivation after discontinuation).
function buildStudentFeeCte(enrollmentWhereSql) {
  return `
    latest_receipt AS (
      SELECT DISTINCT ON (fr.student_academic_year_id)
        fr.student_academic_year_id,
        r.id AS last_receipt_id,
        BTRIM(r.receipt_id) AS last_receipt_code,
        r.date AS last_receipt_date,
        r.amount_paid AS last_amount_paid,
        COALESCE(r.balanced, 0)::numeric AS current_balance
      FROM public.fee_receipt fr
      INNER JOIN public.receipts r
        ON r.id = fr.receipt_id
       AND r.deleted_at IS NULL
      WHERE fr.deleted_at IS NULL
      ORDER BY fr.student_academic_year_id, r.date DESC, r.id DESC
    ),
    studies_agg AS (
      SELECT
        st.student_academic_year_id,
        COALESCE(SUM(st.amount_decided), 0)::numeric AS monthly_fee_amount,
        COALESCE(
          JSON_AGG(
            JSON_BUILD_OBJECT(
              'subject_id', st.subject_id,
              'subject_name', sub.name,
              'medium', st.medium,
              'status', st.status,
              'amount_decided', st.amount_decided,
              'last_updated', st.last_updated
            )
            ORDER BY sub.name ASC NULLS LAST
          ) FILTER (WHERE st.subject_id IS NOT NULL),
          '[]'::json
        ) AS subjects
      FROM public.studies st
      LEFT JOIN public.subjects sub
        ON sub.id = st.subject_id
       AND sub.deleted_at IS NULL
      WHERE st.deleted_at IS NULL
        AND st.status = 'active'::public.status_type
      GROUP BY st.student_academic_year_id
    ),
    passed_agg AS (
      SELECT
        p.student_academic_year_id,
        COALESCE(
          JSON_AGG(
            JSON_BUILD_OBJECT(
              'class_id', p.class_id,
              'class_name', cl.name,
              'batch_id', p.batch_id,
              'medium', p.medium,
              'doa', p.doa,
              'doc', p.doc,
              'note', p.note
            )
            ORDER BY p.doa ASC NULLS LAST, cl.name ASC NULLS LAST
          ) FILTER (WHERE p.class_id IS NOT NULL),
          '[]'::json
        ) AS classes
      FROM public.passed p
      LEFT JOIN public.classes cl
        ON cl.id = p.class_id
       AND cl.deleted_at IS NULL
      WHERE p.deleted_at IS NULL
      GROUP BY p.student_academic_year_id
    ),
    base_students AS (
      SELECT
        s.id AS student_id,
        s.student_id AS student_code,
        s.name AS student_name,
        s.father_name,
        say.id AS student_academic_year_id,
        say.academic_year_id,
        ay.year AS academic_year,
        say.status AS enrollment_status,
        say.last_updated AS cycle_anchor_at,
        (say.last_updated AT TIME ZONE 'Asia/Kolkata')::date AS cycle_anchor_date,
        COALESCE(sa.monthly_fee_amount, 0)::numeric AS monthly_fee_amount,
        COALESCE(lr.current_balance, 0)::numeric AS balance,
        lr.last_receipt_id,
        lr.last_receipt_code,
        lr.last_receipt_date,
        lr.last_amount_paid,
        COALESCE(pa.classes, '[]'::json) AS classes,
        COALESCE(sa.subjects, '[]'::json) AS subjects
      FROM public.students_in_academic_year say
      INNER JOIN public.students s
        ON s.id = say.student_id
      LEFT JOIN public.academic_year ay
        ON ay.id = say.academic_year_id
       AND ay.deleted_at IS NULL
      LEFT JOIN latest_receipt lr
        ON lr.student_academic_year_id = say.id
      LEFT JOIN studies_agg sa
        ON sa.student_academic_year_id = say.id
      LEFT JOIN passed_agg pa
        ON pa.student_academic_year_id = say.id
      WHERE ${enrollmentWhereSql}
    ),
    scheduled_students AS (
      SELECT
        bs.*,
        EXTRACT(DAY FROM bs.cycle_anchor_date)::int AS billing_day,
        CASE
          WHEN (
            MAKE_DATE(
              EXTRACT(YEAR FROM (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int,
              EXTRACT(MONTH FROM (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int,
              LEAST(
                EXTRACT(DAY FROM bs.cycle_anchor_date)::int,
                EXTRACT(
                  DAY FROM (
                    DATE_TRUNC('month', (NOW() AT TIME ZONE 'Asia/Kolkata')::date)
                    + INTERVAL '1 month - 1 day'
                  )
                )::int
              )
            )
          ) >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
          THEN MAKE_DATE(
            EXTRACT(YEAR FROM (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int,
            EXTRACT(MONTH FROM (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int,
            LEAST(
              EXTRACT(DAY FROM bs.cycle_anchor_date)::int,
              EXTRACT(
                DAY FROM (
                  DATE_TRUNC('month', (NOW() AT TIME ZONE 'Asia/Kolkata')::date)
                  + INTERVAL '1 month - 1 day'
                )
              )::int
            )
          )
          ELSE (
            DATE_TRUNC('month', (NOW() AT TIME ZONE 'Asia/Kolkata')::date)
            + INTERVAL '1 month'
          )::date + (
            LEAST(
              EXTRACT(DAY FROM bs.cycle_anchor_date)::int,
              EXTRACT(
                DAY FROM (
                  DATE_TRUNC('month', (NOW() AT TIME ZONE 'Asia/Kolkata')::date)
                  + INTERVAL '2 months - 1 day'
                )
              )::int
            ) - 1
          )
        END AS next_due_date,
        (
          bs.last_receipt_date IS NOT NULL
          AND DATE_TRUNC('month', (bs.last_receipt_date AT TIME ZONE 'Asia/Kolkata'))
            = DATE_TRUNC('month', (NOW() AT TIME ZONE 'Asia/Kolkata'))
          AND (bs.last_receipt_date AT TIME ZONE 'Asia/Kolkata') >= bs.cycle_anchor_at
        ) AS paid_in_current_cycle
      FROM base_students bs
    ),
    classified_students AS (
      SELECT
        ss.*,
        (ss.next_due_date - (NOW() AT TIME ZONE 'Asia/Kolkata')::date) AS days_until_due,
        (
          ss.enrollment_status = 'active'::public.status_type
          AND NOT ss.paid_in_current_cycle
          AND ss.next_due_date BETWEEN (NOW() AT TIME ZONE 'Asia/Kolkata')::date
            AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date + $2::int)
        ) AS is_upcoming,
        (
          ss.enrollment_status = 'active'::public.status_type
          AND NOT ss.paid_in_current_cycle
          AND ss.cycle_anchor_date < (NOW() AT TIME ZONE 'Asia/Kolkata')::date
          AND ss.next_due_date < (NOW() AT TIME ZONE 'Asia/Kolkata')::date
        ) AS is_overdued,
        (ss.balance <> 0) AS has_balance
      FROM scheduled_students ss
    )
  `;
}

// 1. GET /api/fees/overview/:academic_year_id (and /overview/overview/:academic_year_id alias)
async function handleOverview(req, res) {
  const academicYearId = parsePositiveInt(req.params.academic_year_id);
  if (!academicYearId) {
    return res.status(400).json({ error: 'Valid positive integer academic_year_id is required' });
  }

  const upcomingWindow =
    req.query?.upcoming_window === undefined || String(req.query.upcoming_window).trim() === ''
      ? DEFAULT_UPCOMING_WINDOW
      : parsePositiveInt(req.query.upcoming_window);

  if (!upcomingWindow || upcomingWindow > 365) {
    return res.status(400).json({ error: 'upcoming_window must be between 1 and 365 days' });
  }

  const params = [academicYearId, upcomingWindow];
  const filterRes = buildEnrollmentFilters(req.query ?? {}, params);
  if (filterRes.error) {
    return res.status(400).json({ error: filterRes.error });
  }

  try {
    const cte = buildStudentFeeCte(filterRes.conditions.join(' AND '));
    const { rows } = await pool.query(
      `
      WITH ${cte}
      SELECT
        COALESCE(SUM(monthly_fee_amount) FILTER (WHERE is_upcoming), 0)::numeric AS upcoming_amount,
        COUNT(*) FILTER (WHERE is_upcoming)::int AS upcoming_students,
        COALESCE(SUM(monthly_fee_amount) FILTER (WHERE is_overdued), 0)::numeric AS overdued_amount,
        COUNT(*) FILTER (WHERE is_overdued)::int AS overdued_students,
        COALESCE(SUM(balance) FILTER (WHERE balance > 0), 0)::numeric AS balanced_positive_amount,
        COALESCE(SUM(balance) FILTER (WHERE balance < 0), 0)::numeric AS balanced_negative_amount,
        COALESCE(SUM(balance) FILTER (WHERE balance <> 0), 0)::numeric AS balanced_net_amount,
        COUNT(*) FILTER (WHERE balance <> 0)::int AS balanced_students
      FROM classified_students;
      `,
      params
    );

    const r = rows[0];
    return res.json({
      academic_year_id: academicYearId,
      upcoming_window: upcomingWindow,
      filters: filterRes.applied,
      overview: {
        upcoming_amount: Number(r.upcoming_amount),
        overdued_amount: Number(r.overdued_amount),
        balanced: {
          positive_amount: Number(r.balanced_positive_amount),
          negative_amount: Number(r.balanced_negative_amount),
          net_amount: Number(r.balanced_net_amount),
        },
      },
      counts: {
        upcoming_students: r.upcoming_students,
        overdued_students: r.overdued_students,
        balanced_students: r.balanced_students,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

router.get('/overview/:academic_year_id', handleOverview);
router.get('/overview/overview/:academic_year_id', handleOverview);

// 2. GET /api/fees/date/:date — Receipts & total collected on a date (defaults to today)
async function handleDateCollection(req, res) {
  const targetDate =
    req.params.date === 'today' ? parseIsoDateOrToday(undefined) : parseIsoDateOrToday(req.params.date);

  if (!targetDate) {
    return res.status(400).json({ error: 'date must be YYYY-MM-DD or "today"' });
  }

  const academicYearId =
    req.query?.academic_year_id === undefined || String(req.query.academic_year_id).trim() === ''
      ? null
      : parsePositiveInt(req.query.academic_year_id);

  if (
    req.query?.academic_year_id !== undefined &&
    String(req.query.academic_year_id).trim() !== '' &&
    !academicYearId
  ) {
    return res.status(400).json({ error: 'academic_year_id must be a positive integer' });
  }

  const { limit, offset } = parsePagination(req.query ?? {});
  const page = Math.floor(offset / limit) + 1;

  const conditions = [
    'r.deleted_at IS NULL',
    "(r.date AT TIME ZONE 'Asia/Kolkata')::date = $1::date",
  ];
  const params = [targetDate];

  if (academicYearId) {
    params.push(academicYearId);
    conditions.push(`say.academic_year_id = $${params.length}`);
  }

  const classFilter = cleanText(req.query?.class ?? req.query?.class_id);
  if (classFilter) {
    params.push(classFilter);
    const idx = params.length;
    conditions.push(
      isValidUuid(classFilter)
        ? `EXISTS (SELECT 1 FROM public.passed p WHERE p.student_academic_year_id = say.id AND p.deleted_at IS NULL AND p.class_id = $${idx}::uuid)`
        : `EXISTS (SELECT 1 FROM public.passed p INNER JOIN public.classes cl ON cl.id = p.class_id WHERE p.student_academic_year_id = say.id AND p.deleted_at IS NULL AND LOWER(cl.name) = LOWER($${idx}))`
    );
  }

  const subjectFilter = cleanText(req.query?.subject ?? req.query?.subject_id);
  if (subjectFilter) {
    params.push(subjectFilter);
    const idx = params.length;
    conditions.push(
      isValidUuid(subjectFilter)
        ? `EXISTS (SELECT 1 FROM public.studies st WHERE st.student_academic_year_id = say.id AND st.deleted_at IS NULL AND st.subject_id = $${idx}::uuid)`
        : `EXISTS (SELECT 1 FROM public.studies st INNER JOIN public.subjects sub ON sub.id = st.subject_id WHERE st.student_academic_year_id = say.id AND st.deleted_at IS NULL AND LOWER(sub.name) = LOWER($${idx}))`
    );
  }

  params.push(limit, offset);
  const limitIdx = params.length - 1;
  const offsetIdx = params.length;

  try {
    const { rows } = await pool.query(
      `
      SELECT
        r.id AS receipt_id,
        BTRIM(r.receipt_id) AS receipt_code,
        r.date,
        r.from_to,
        r.amount_paid,
        r.balanced,
        r.received_by,
        r.note,
        say.id AS student_academic_year_id,
        say.academic_year_id,
        s.id AS student_id,
        s.student_id AS student_code,
        s.name AS student_name,
        COUNT(*) OVER()::int AS total_count,
        COALESCE(SUM(r.amount_paid) OVER(), 0)::numeric AS total_collected
      FROM public.receipts r
      LEFT JOIN public.fee_receipt fr
        ON fr.receipt_id = r.id
       AND fr.deleted_at IS NULL
      LEFT JOIN public.students_in_academic_year say
        ON say.id = fr.student_academic_year_id
       AND say.deleted_at IS NULL
      LEFT JOIN public.students s
        ON s.id = say.student_id
       AND s.deleted_at IS NULL
      WHERE ${conditions.join(' AND ')}
      ORDER BY r.date DESC, BTRIM(r.receipt_id) DESC
      LIMIT $${limitIdx}
      OFFSET $${offsetIdx};
      `,
      params
    );

    const total = rows.length > 0 ? rows[0].total_count : 0;
    const totalCollected = rows.length > 0 ? Number(rows[0].total_collected) : 0;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return res.json({
      date: targetDate,
      academic_year_id: academicYearId,
      total_collected: totalCollected,
      page,
      limit,
      offset,
      max_limit: PAGINATION.MAX_LIMIT,
      count: rows.length,
      total,
      total_pages: totalPages,
      has_next: offset + rows.length < total,
      has_prev: offset > 0,
      receipts: rows.map(({ total_count, total_collected: _tc, ...row }) => ({
        ...row,
        amount_paid: Number(row.amount_paid),
        balanced: row.balanced !== null ? Number(row.balanced) : null,
      })),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

router.get('/date/:date', handleDateCollection);
router.get('/date', (req, res) => {
  req.params.date = 'today';
  return handleDateCollection(req, res);
});

// Shared paginated student list handler for upcoming, overdued, and balanced
async function handleStudentBucket(req, res, bucket) {
  const academicYearId = parsePositiveInt(req.params.academic_year_id);
  if (!academicYearId) {
    return res.status(400).json({ error: 'Valid positive integer academic_year_id is required' });
  }

  const upcomingWindow =
    bucket === 'upcoming'
      ? req.query?.upcoming_window === undefined || String(req.query.upcoming_window).trim() === ''
        ? DEFAULT_UPCOMING_WINDOW
        : parsePositiveInt(req.query.upcoming_window)
      : DEFAULT_UPCOMING_WINDOW;

  if (bucket === 'upcoming' && (!upcomingWindow || upcomingWindow > 365)) {
    return res.status(400).json({ error: 'upcoming_window must be between 1 and 365 days' });
  }

  const balanceSide = bucket === 'balanced' ? parseBalanceSide(req.query?.side) : 'all';
  if (!balanceSide) {
    return res.status(400).json({ error: 'side must be one of: all, positive, negative' });
  }

  const { limit, offset } = parsePagination(req.query ?? {});
  const page = Math.floor(offset / limit) + 1;

  const params = [academicYearId, upcomingWindow];
  const filterRes = buildEnrollmentFilters(req.query ?? {}, params);
  if (filterRes.error) {
    return res.status(400).json({ error: filterRes.error });
  }

  const bucketPredicate =
    bucket === 'upcoming'
      ? 'is_upcoming'
      : bucket === 'overdued'
        ? 'is_overdued'
        : balanceSide === 'positive'
          ? 'balance > 0'
          : balanceSide === 'negative'
            ? 'balance < 0'
            : 'balance <> 0';

  const amountExpr = bucket === 'balanced' ? 'balance' : 'monthly_fee_amount';
  const orderBy =
    bucket === 'balanced'
      ? 'ABS(balance) DESC, student_name ASC'
      : 'next_due_date ASC, student_name ASC';

  params.push(limit, offset);
  const limitIdx = params.length - 1;
  const offsetIdx = params.length;

  try {
    const cte = buildStudentFeeCte(filterRes.conditions.join(' AND '));
    const { rows } = await pool.query(
      `
      WITH ${cte},
      filtered_bucket AS (
        SELECT *
        FROM classified_students
        WHERE ${bucketPredicate}
      ),
      bucket_summary AS (
        SELECT
          COUNT(*)::int AS total_count,
          COALESCE(SUM(${amountExpr}), 0)::numeric AS bucket_total_amount
        FROM filtered_bucket
      )
      SELECT
        fb.*,
        bs.total_count,
        bs.bucket_total_amount
      FROM filtered_bucket fb
      CROSS JOIN bucket_summary bs
      ORDER BY ${orderBy}
      LIMIT $${limitIdx}
      OFFSET $${offsetIdx};
      `,
      params
    );

    const total = rows.length > 0 ? rows[0].total_count : 0;
    const bucketTotalAmount = rows.length > 0 ? Number(rows[0].bucket_total_amount) : 0;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return res.json({
      bucket,
      academic_year_id: academicYearId,
      ...(bucket === 'upcoming' ? { upcoming_window: upcomingWindow } : {}),
      ...(bucket === 'balanced' ? { side: balanceSide } : {}),
      filters: filterRes.applied,
      page,
      limit,
      offset,
      max_limit: PAGINATION.MAX_LIMIT,
      count: rows.length,
      total,
      total_pages: totalPages,
      bucket_total_amount: bucketTotalAmount,
      has_next: offset + rows.length < total,
      has_prev: offset > 0,
      students: rows.map((row) => ({
        student_id: row.student_id,
        student_code: row.student_code,
        name: row.student_name,
        father_name: row.father_name,
        student_academic_year_id: row.student_academic_year_id,
        academic_year_id: row.academic_year_id,
        academic_year: row.academic_year,
        enrollment_status: row.enrollment_status,
        cycle_anchor_at: row.cycle_anchor_at,
        cycle_anchor_date: row.cycle_anchor_date,
        billing_day: row.billing_day,
        next_due_date: row.next_due_date,
        days_until_due: Number(row.days_until_due),
        paid_in_current_cycle: Boolean(row.paid_in_current_cycle),
        amount: bucket === 'balanced' ? Number(row.balance) : Number(row.monthly_fee_amount),
        monthly_fee_amount: Number(row.monthly_fee_amount),
        balance: Number(row.balance),
        last_receipt: row.last_receipt_id
          ? {
              receipt_id: row.last_receipt_id,
              receipt_code: row.last_receipt_code,
              date: row.last_receipt_date,
              amount_paid: Number(row.last_amount_paid),
            }
          : null,
        classes: row.classes,
        subjects: row.subjects,
      })),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

// 3. GET /api/fees/upcoming/:academic_year_id?upcoming_window=7&class=&subject=&batch_id=&medium=
router.get('/upcoming/:academic_year_id', (req, res) => handleStudentBucket(req, res, 'upcoming'));

// 4. GET /api/fees/overdued/:academic_year_id?class=&subject=&batch_id=&medium=
router.get('/overdued/:academic_year_id', (req, res) => handleStudentBucket(req, res, 'overdued'));

// 5. GET /api/fees/balanced/:academic_year_id?side=all|positive|negative&class=&subject=&batch_id=&medium=
router.get('/balanced/:academic_year_id', (req, res) => handleStudentBucket(req, res, 'balanced'));

// GET /api/fees/:id — Single active fee catalog row (kept last so named routes match first)
router.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'Invalid fee id' });
  }
  try {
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
        ay.year AS academic_year
      FROM public.fees f
      LEFT JOIN public.subjects sub ON sub.id = f.subject_id AND sub.deleted_at IS NULL
      LEFT JOIN public.classes cl ON cl.id = f.class_id AND cl.deleted_at IS NULL
      LEFT JOIN public.academic_year ay ON ay.id = f.academic_year_id AND ay.deleted_at IS NULL
      WHERE f.id = $1 AND f.deleted_at IS NULL;
      `,
      [id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Active fee record not found' });
    }
    return res.json({ id: rows[0].id, fee: rows[0] });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
