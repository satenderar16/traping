import { Router } from 'express';
import { pool } from '../../config/db.js';

const router = Router();

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_BATCHES = new Set(['i', 'ii', 'iii']); // can be updated based on DB

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parsePositiveInt(value, fallback = null) {
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed > 0) return parsed;
  return fallback;
}

function parseBatchList(rawBatch) {
  const cleaned = cleanText(rawBatch);
  if (!cleaned) return { batches: [], invalid: [] };

  const parts = [
    ...new Set(
      cleaned
        .split(',')
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean)
    ),
  ];

  const batches = parts.filter((b) => ALLOWED_BATCHES.has(b));
  const invalid = parts.filter((b) => !ALLOWED_BATCHES.has(b));

  return { batches, invalid };
}

// GET /api/students/search — Paginated search by contact, fathername and filter by class, batch
router.get('/search', async (req, res) => {
  const contactFilter = cleanText(req.query.contact);
  const fatherNameFilter = cleanText(req.query.fathername ?? req.query.father_name);
  const classFilter = cleanText(req.query.class);
  const academicYearId =
    req.query.academic_year_id !== undefined
      ? parsePositiveInt(req.query.academic_year_id)
      : null;

  const page = req.query.page !== undefined ? parsePositiveInt(req.query.page) : 1;
  const rawLimit = req.query.limit !== undefined ? parsePositiveInt(req.query.limit) : 20;

  if (req.query.academic_year_id !== undefined && !academicYearId) {
    return res.status(400).json({ error: 'academic_year_id must be a positive integer' });
  }
  if (!page) {
    return res.status(400).json({ error: 'page must be a positive integer' });
  }
  if (!rawLimit) {
    return res.status(400).json({ error: 'limit must be a positive integer' });
  }

  const { batches: batchList, invalid: invalidBatches } = parseBatchList(req.query.batch);
  if (invalidBatches.length > 0) {
    return res.status(400).json({
      error: `Invalid batch value(s): ${invalidBatches.join(', ')}. Allowed batches: i, ii, iii`,
    });
  }

  const limit = Math.min(rawLimit, 100);
  const offset = (page - 1) * limit;

  const values = [];
  const conditions = ['s.deleted_at IS NULL'];

  if (contactFilter) {
    values.push(`%${contactFilter}%`);
    conditions.push(`
      EXISTS (
        SELECT 1
        FROM public.student_contact sc_flt
        INNER JOIN public.contacts c_flt
          ON c_flt.id = sc_flt.contact_id
         AND c_flt.deleted_at IS NULL
        WHERE sc_flt.student_id = s.id
          AND sc_flt.deleted_at IS NULL
          AND c_flt.contact ILIKE $${values.length}
      )
    `);
  }

  if (fatherNameFilter) {
    values.push(`%${fatherNameFilter}%`);
    conditions.push(`s.father_name ILIKE $${values.length}`);
  }

  if (classFilter) {
    values.push(`%${classFilter}%`);
    const likeIdx = values.length;
    values.push(classFilter);
    const exactIdx = values.length;

    let yearClause = '';
    if (academicYearId) {
      values.push(academicYearId);
      yearClause = ` AND say_cls.academic_year_id = $${values.length}`;
    }

    conditions.push(`
      EXISTS (
        SELECT 1
        FROM public.students_in_academic_year say_cls
        INNER JOIN public.passed p_cls
          ON p_cls.student_academic_year_id = say_cls.id
         AND p_cls.deleted_at IS NULL
        LEFT JOIN public.classes cl_cls
          ON cl_cls.id = p_cls.class_id
         AND cl_cls.deleted_at IS NULL
        WHERE say_cls.student_id = s.id
          AND say_cls.deleted_at IS NULL
          ${yearClause}
          AND (
            cl_cls.name ILIKE $${likeIdx}
            OR p_cls.class_id::text = $${exactIdx}
          )
      )
    `);
  }

  if (batchList.length > 0) {
    values.push(batchList);
    const batchIdx = values.length;

    let yearClause = '';
    if (academicYearId) {
      values.push(academicYearId);
      yearClause = ` AND say_bat.academic_year_id = $${values.length}`;
    }

    conditions.push(`
      EXISTS (
        SELECT 1
        FROM public.students_in_academic_year say_bat
        INNER JOIN public.passed p_bat
          ON p_bat.student_academic_year_id = say_bat.id
         AND p_bat.deleted_at IS NULL
        WHERE say_bat.student_id = s.id
          AND say_bat.deleted_at IS NULL
          ${yearClause}
          AND p_bat.batch = ANY($${batchIdx}::public.batch_type[])
      )
    `);
  }

  // Fetch limit + 1 to detect whether another page exists
  values.push(limit + 1);
  const limitParamIdx = values.length;

  values.push(offset);
  const offsetParamIdx = values.length;

  try {
    const { rows } = await pool.query(
      `
      SELECT
        s.id,
        s.name,
        s.father_name,
        s.created_at,
        COALESCE(
          ARRAY_AGG(DISTINCT c.contact) FILTER (WHERE c.contact IS NOT NULL),
          '{}'
        ) AS contacts,
        COALESCE(
          JSON_AGG(
            DISTINCT JSONB_BUILD_OBJECT(
              'student_academic_year_id', say.id,
              'academic_year_id', say.academic_year_id,
              'academic_year', ay.year,
              'status', say.status,
              'class_id', cl.id,
              'class_name', cl.name,
              'batch', p.batch,
              'medium', p.medium
            )
          ) FILTER (WHERE say.id IS NOT NULL),
          '[]'
        ) AS enrollments
      FROM public.students s
      LEFT JOIN public.student_contact sc
        ON sc.student_id = s.id
       AND sc.deleted_at IS NULL
      LEFT JOIN public.contacts c
        ON c.id = sc.contact_id
       AND c.deleted_at IS NULL
      LEFT JOIN public.students_in_academic_year say
        ON say.student_id = s.id
       AND say.deleted_at IS NULL
      LEFT JOIN public.academic_year ay
        ON ay.id = say.academic_year_id
       AND ay.deleted_at IS NULL
      LEFT JOIN public.passed p
        ON p.student_academic_year_id = say.id
       AND p.deleted_at IS NULL
      LEFT JOIN public.classes cl
        ON cl.id = p.class_id
       AND cl.deleted_at IS NULL
      WHERE ${conditions.join(' AND ')}
      GROUP BY s.id, s.name, s.father_name, s.created_at
      ORDER BY s.name ASC, s.id ASC
      LIMIT $${limitParamIdx}
      OFFSET $${offsetParamIdx};
      `,
      values
    );

    const has_next = rows.length > limit;
    const has_prev = page > 1;
    const students = has_next ? rows.slice(0, limit) : rows;

    return res.json({
      page,
      limit,
      count: students.length,
      has_next,
      has_prev,
      filters: {
        contact: contactFilter,
        fathername: fatherNameFilter,
        class: classFilter,
        batch: batchList,
        academic_year_id: academicYearId,
      },
      students,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// GET /api/students/:student_id/:academic_year_id — Student details for a specific academic year
router.get('/:student_id/:academic_year_id', async (req, res, next) => {
  const { student_id } = req.params;

  // Let non-UUID first-segment requests fall through to /:academic_year_id
  if (!UUID_REGEX.test(student_id)) {
    return next();
  }

  const academicYearId = parsePositiveInt(req.params.academic_year_id);
  if (!academicYearId) {
    return res.status(400).json({ error: 'Valid positive integer academic_year_id is required' });
  }

  try {
    const enrollmentRes = await pool.query(
      `
      SELECT
        s.id AS student_id,
        s.name,
        s.father_name,
        s.created_at,
        COALESCE(
          ARRAY_AGG(DISTINCT c.contact) FILTER (WHERE c.contact IS NOT NULL),
          '{}'
        ) AS contacts,
        say.id AS student_academic_year_id,
        say.academic_year_id,
        ay.year AS academic_year,
        say.status,
        say.last_updated
      FROM public.students s
      INNER JOIN public.students_in_academic_year say
        ON say.student_id = s.id
       AND say.deleted_at IS NULL
      LEFT JOIN public.academic_year ay
        ON ay.id = say.academic_year_id
       AND ay.deleted_at IS NULL
      LEFT JOIN public.student_contact sc
        ON sc.student_id = s.id
       AND sc.deleted_at IS NULL
      LEFT JOIN public.contacts c
        ON c.id = sc.contact_id
       AND c.deleted_at IS NULL
      WHERE s.id = $1
        AND s.deleted_at IS NULL
        AND say.academic_year_id = $2
      GROUP BY
        s.id,
        s.name,
        s.father_name,
        s.created_at,
        say.id,
        say.academic_year_id,
        ay.year,
        say.status,
        say.last_updated;
      `,
      [student_id, academicYearId]
    );

    if (enrollmentRes.rows.length === 0) {
      return res.status(404).json({
        error: 'Active student enrollment not found for the specified academic year',
      });
    }

    const enrollment = enrollmentRes.rows[0];
    const sayId = enrollment.student_academic_year_id;

    const [classesRes, subjectsRes, receiptsRes] = await Promise.all([
      // 1. Classes & batches (passed)
      pool.query(
        `
        SELECT
          p.id AS passed_id,
          p.class_id,
          cl.name AS class_name,
          p.batch,
          p.medium,
          p.doa,
          p.doc,
          p.note
        FROM public.passed p
        LEFT JOIN public.classes cl
          ON cl.id = p.class_id
         AND cl.deleted_at IS NULL
        WHERE p.student_academic_year_id = $1
          AND p.deleted_at IS NULL
        ORDER BY cl.name ASC NULLS LAST;
        `,
        [sayId]
      ),

      // 2. Enrolled subjects (studies) + standard subject fee (fees)
      pool.query(
        `
        SELECT DISTINCT ON (st.id)
          st.id AS studies_id,
          st.subject_id,
          sub.name AS subject_name,
          sub.about AS subject_about,
          p.class_id,
          cl.name AS class_name,
          st.medium,
          st.amount_decided,
          f.id AS fee_id,
          f.amount AS standard_fee_amount,
          st.status,
          st.last_updated
        FROM public.studies st
        LEFT JOIN public.subjects sub
          ON sub.id = st.subject_id
         AND sub.deleted_at IS NULL
        LEFT JOIN public.passed p
          ON p.student_academic_year_id = st.student_academic_year_id
         AND p.deleted_at IS NULL
        LEFT JOIN public.classes cl
          ON cl.id = p.class_id
         AND cl.deleted_at IS NULL
        LEFT JOIN public.fees f
          ON f.subject_id = st.subject_id
         AND f.medium = st.medium
         AND f.academic_year_id = $2
         AND f.deleted_at IS NULL
         AND (p.class_id IS NULL OR f.class_id = p.class_id)
        WHERE st.student_academic_year_id = $1
          AND st.deleted_at IS NULL
        ORDER BY st.id, cl.name ASC NULLS LAST, sub.name ASC NULLS LAST;
        `,
        [sayId, academicYearId]
      ),

      // 3. Receipts (fee_receipt + receipts)
      pool.query(
        `
        SELECT
          fr.id AS fee_receipt_id,
          fr.status AS fee_receipt_status,
          fr.subject_id,
          sub.name AS subject_name,
          r.id AS receipt_id,
          r.date,
          r.from_to,
          r.amount_paid,
          r.balanced,
          r.received_by,
          r.note
        FROM public.fee_receipt fr
        INNER JOIN public.receipts r
          ON r.id = fr.receipt_id
         AND r.deleted_at IS NULL
        LEFT JOIN public.subjects sub
          ON sub.id = fr.subject_id
         AND sub.deleted_at IS NULL
        WHERE fr.student_academic_year_id = $1
          AND fr.deleted_at IS NULL
        ORDER BY r.date DESC, r.id DESC;
        `,
        [sayId]
      ),
    ]);

    const totalDecided = subjectsRes.rows.reduce(
      (sum, item) => sum + Number(item.amount_decided || 0),
      0
    );
    const totalStandardFee = subjectsRes.rows.reduce(
      (sum, item) => sum + Number(item.standard_fee_amount || 0),
      0
    );
    const totalPaid = receiptsRes.rows.reduce(
      (sum, item) => sum + Number(item.amount_paid || 0),
      0
    );

    return res.json({
      student: {
        id: enrollment.student_id,
        name: enrollment.name,
        father_name: enrollment.father_name,
        created_at: enrollment.created_at,
        contacts: enrollment.contacts,
      },
      academic_year: {
        student_academic_year_id: enrollment.student_academic_year_id,
        academic_year_id: enrollment.academic_year_id,
        year: enrollment.academic_year,
        status: enrollment.status,
        last_updated: enrollment.last_updated,
      },
      classes: classesRes.rows,
      subjects: subjectsRes.rows,
      receipts: receiptsRes.rows,
      fee_summary: {
        total_standard_fee: Number(totalStandardFee.toFixed(2)),
        total_amount_decided: Number(totalDecided.toFixed(2)),
        total_amount_paid: Number(totalPaid.toFixed(2)),
        remaining_balance: Number((totalDecided - totalPaid).toFixed(2)),
      },
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// GET /api/students/:student_id — Student details, academic years, and receipts
router.get('/:student_id', async (req, res, next) => {
  const { student_id } = req.params;
  if (!UUID_REGEX.test(student_id)) {
    return next();
  }

  try {
    const studentRes = await pool.query(
      `
      SELECT
        s.id,
        s.name,
        s.father_name,
        s.created_at,
        COALESCE(
          ARRAY_AGG(DISTINCT c.contact) FILTER (WHERE c.contact IS NOT NULL),
          '{}'
        ) AS contacts
      FROM public.students s
      LEFT JOIN public.student_contact sc
        ON sc.student_id = s.id
       AND sc.deleted_at IS NULL
      LEFT JOIN public.contacts c
        ON c.id = sc.contact_id
       AND c.deleted_at IS NULL
      WHERE s.id = $1
        AND s.deleted_at IS NULL
      GROUP BY s.id, s.name, s.father_name, s.created_at;
      `,
      [student_id]
    );

    if (studentRes.rows.length === 0) {
      return res.status(404).json({ error: 'Active student not found' });
    }

    const { rows: academicYears } = await pool.query(
      `
      SELECT
        say.id AS student_academic_year_id,
        say.academic_year_id,
        ay.year AS academic_year,
        say.status,
        say.last_updated,
        COALESCE(
          JSON_AGG(
            DISTINCT JSONB_BUILD_OBJECT(
              'fee_receipt_id', fr.id,
              'fee_receipt_status', fr.status,
              'subject_id', fr.subject_id,
              'subject_name', sub.name,
              'receipt_id', r.id,
              'date', r.date,
              'from_to', r.from_to,
              'amount_paid', r.amount_paid,
              'balanced', r.balanced,
              'received_by', r.received_by,
              'note', r.note
            )
          ) FILTER (WHERE fr.id IS NOT NULL AND r.id IS NOT NULL),
          '[]'
        ) AS receipts
      FROM public.students_in_academic_year say
      LEFT JOIN public.academic_year ay
        ON ay.id = say.academic_year_id
       AND ay.deleted_at IS NULL
      LEFT JOIN public.fee_receipt fr
        ON fr.student_academic_year_id = say.id
       AND fr.deleted_at IS NULL
      LEFT JOIN public.receipts r
        ON r.id = fr.receipt_id
       AND r.deleted_at IS NULL
      LEFT JOIN public.subjects sub
        ON sub.id = fr.subject_id
       AND sub.deleted_at IS NULL
      WHERE say.student_id = $1
        AND say.deleted_at IS NULL
      GROUP BY
        say.id,
        say.academic_year_id,
        ay.id,
        ay.year,
        say.status,
        say.last_updated
      ORDER BY ay.id DESC NULLS LAST;
      `,
      [student_id]
    );

    const row = studentRes.rows[0];

    return res.json({
      student: {
        id: row.id,
        name: row.name,
        father_name: row.father_name,
        created_at: row.created_at,
        contacts: row.contacts,
      },
      academic_years: academicYears,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// GET /api/students/:academic_year_id?page=1&limit=20&class=...&subject=...&batch=...
router.get('/:academic_year_id', async (req, res) => {
  const academicYearId = parsePositiveInt(req.params.academic_year_id);
  const page = req.query.page !== undefined ? parsePositiveInt(req.query.page) : 1;
  const rawLimit = req.query.limit !== undefined ? parsePositiveInt(req.query.limit) : 20;

  if (!academicYearId) {
    return res.status(400).json({ error: 'Valid positive integer academic_year_id is required' });
  }
  if (!page) {
    return res.status(400).json({ error: 'page must be a positive integer' });
  }
  if (!rawLimit) {
    return res.status(400).json({ error: 'limit must be a positive integer' });
  }

  const classFilter = cleanText(req.query.class);
  const subjectFilter = cleanText(req.query.subject);
  const { batches: batchList, invalid: invalidBatches } = parseBatchList(req.query.batch);

  if (invalidBatches.length > 0) {
    return res.status(400).json({
      error: `Invalid batch value(s): ${invalidBatches.join(', ')}. Allowed batches: i, ii, iii`,
    });
  }

  const limit = Math.min(rawLimit, 100);
  const offset = (page - 1) * limit;

  const values = [academicYearId];
  const conditions = [
    's.deleted_at IS NULL',
    'say.deleted_at IS NULL',
    'say.academic_year_id = $1',
  ];

  if (classFilter) {
    values.push(`%${classFilter}%`);
    const idx = values.length;
    values.push(classFilter);
    const exactIdx = values.length;
    conditions.push(`
      EXISTS (
        SELECT 1
        FROM public.passed p_cls
        LEFT JOIN public.classes cl_cls
          ON cl_cls.id = p_cls.class_id
         AND cl_cls.deleted_at IS NULL
        WHERE p_cls.student_academic_year_id = say.id
          AND p_cls.deleted_at IS NULL
          AND (
            cl_cls.name ILIKE $${idx}
            OR p_cls.class_id::text = $${exactIdx}
          )
      )
    `);
  }

  if (subjectFilter) {
    values.push(`%${subjectFilter}%`);
    const idx = values.length;
    values.push(subjectFilter);
    const exactIdx = values.length;
    conditions.push(`
      EXISTS (
        SELECT 1
        FROM public.studies st_sub
        LEFT JOIN public.subjects sub_sub
          ON sub_sub.id = st_sub.subject_id
         AND sub_sub.deleted_at IS NULL
        WHERE st_sub.student_academic_year_id = say.id
          AND st_sub.deleted_at IS NULL
          AND (
            sub_sub.name ILIKE $${idx}
            OR st_sub.subject_id::text = $${exactIdx}
          )
      )
    `);
  }

  if (batchList.length > 0) {
    values.push(batchList);
    const batchIdx = values.length;
    conditions.push(`
      EXISTS (
        SELECT 1
        FROM public.passed p_bat
        WHERE p_bat.student_academic_year_id = say.id
          AND p_bat.deleted_at IS NULL
          AND LOWER(TRIM(p_bat.batch::text)) = ANY($${batchIdx}::text[])
      )
    `);
  }

  // Fetch limit + 1 to determine has_next accurately
  values.push(limit + 1);
  const limitParamIdx = values.length;

  values.push(offset);
  const offsetParamIdx = values.length;

  try {
    const { rows } = await pool.query(
      `
      SELECT
        s.id,
        s.name,
        s.father_name,
        say.id AS student_academic_year_id,
        say.academic_year_id,
        ay.year AS academic_year,
        say.status,
        COALESCE(
          ARRAY_AGG(DISTINCT c.contact) FILTER (WHERE c.contact IS NOT NULL),
          '{}'
        ) AS contacts,
        COALESCE(
          JSON_AGG(
            DISTINCT JSONB_BUILD_OBJECT(
              'subject_id', sub.id,
              'subject_name', sub.name,
              'medium', st.medium,
              'status', st.status
            )
          ) FILTER (WHERE st.id IS NOT NULL),
          '[]'
        ) AS subjects,
        COALESCE(
          JSON_AGG(
            DISTINCT JSONB_BUILD_OBJECT(
              'class_id', cl.id,
              'class_name', cl.name,
              'batch', p.batch,
              'medium', p.medium
            )
          ) FILTER (WHERE p.id IS NOT NULL),
          '[]'
        ) AS classes_batches
      FROM public.students s
      INNER JOIN public.students_in_academic_year say
        ON say.student_id = s.id
      LEFT JOIN public.academic_year ay
        ON ay.id = say.academic_year_id
       AND ay.deleted_at IS NULL
      LEFT JOIN public.student_contact sc
        ON sc.student_id = s.id
       AND sc.deleted_at IS NULL
      LEFT JOIN public.contacts c
        ON c.id = sc.contact_id
       AND c.deleted_at IS NULL
      LEFT JOIN public.studies st
        ON st.student_academic_year_id = say.id
       AND st.deleted_at IS NULL
      LEFT JOIN public.subjects sub
        ON sub.id = st.subject_id
       AND sub.deleted_at IS NULL
      LEFT JOIN public.passed p
        ON p.student_academic_year_id = say.id
       AND p.deleted_at IS NULL
      LEFT JOIN public.classes cl
        ON cl.id = p.class_id
       AND cl.deleted_at IS NULL
      WHERE ${conditions.join(' AND ')}
      GROUP BY
        s.id,
        s.name,
        s.father_name,
        say.id,
        say.academic_year_id,
        ay.year,
        say.status
      ORDER BY s.name ASC, s.id ASC
      LIMIT $${limitParamIdx}
      OFFSET $${offsetParamIdx};
      `,
      values
    );

    const has_next = rows.length > limit;
    const has_prev = page > 1;
    const students = has_next ? rows.slice(0, limit) : rows;

    return res.json({
      academic_year_id: academicYearId,
      page,
      limit,
      count: students.length,
      has_next,
      has_prev,
      filters: {
        class: classFilter,
        subject: subjectFilter,
        batch: batchList,
      },
      students,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;