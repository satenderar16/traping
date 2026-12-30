import { Router } from 'express';
import { pool } from '../../config/db.js';
import {
  UUID_REGEX,
  PAGINATION,
  isValidUuid,
  parsePagination,
} from '../../config/constants.js';

const router = Router();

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

function appendEntityFilterCondition(
  values,
  conditions,
  {
    filterValue,
    academicYearId,
    tableName,
    alias,
    joinSql,
    idColumn,
    nameColumn,
  }
) {
  if (!filterValue) return;

  let yearClause = '';
  if (academicYearId) {
    values.push(academicYearId);
    yearClause = ` AND say_flt.academic_year_id = $${values.length}`;
  }

  values.push(`%${filterValue}%`);
  const likeIdx = values.length;

  if (isValidUuid(filterValue)) {
    values.push(filterValue);
    const uuidIdx = values.length;
    conditions.push(`
      EXISTS (
        SELECT 1
        FROM public.students_in_academic_year say_flt
        INNER JOIN ${tableName} ${alias}
          ON ${alias}.student_academic_year_id = say_flt.id
         AND ${alias}.deleted_at IS NULL
        ${joinSql}
        WHERE say_flt.student_id = s.id
          AND say_flt.deleted_at IS NULL
          ${yearClause}
          AND (${idColumn} = $${uuidIdx}::uuid OR ${nameColumn} ILIKE $${likeIdx})
      )
    `);
  } else {
    conditions.push(`
      EXISTS (
        SELECT 1
        FROM public.students_in_academic_year say_flt
        INNER JOIN ${tableName} ${alias}
          ON ${alias}.student_academic_year_id = say_flt.id
         AND ${alias}.deleted_at IS NULL
        ${joinSql}
        WHERE say_flt.student_id = s.id
          AND say_flt.deleted_at IS NULL
          ${yearClause}
          AND ${nameColumn} ILIKE $${likeIdx}
      )
    `);
  }
}

// GET /api/students/search — Paginated search by name, student_code, contact, fathername, class, batch_id
router.get('/search', async (req, res) => {
  const queryText = cleanText(req.query.q ?? req.query.name ?? req.query.student_id);
  const contactFilter = cleanText(req.query.contact);
  const fatherNameFilter = cleanText(req.query.fathername ?? req.query.father_name);
  const classFilter = cleanText(req.query.class ?? req.query.class_id);
  const batchIdFilter = cleanText(req.query.batch_id);
  const academicYearId =
    req.query.academic_year_id !== undefined && String(req.query.academic_year_id).trim() !== ''
      ? parsePositiveInt(req.query.academic_year_id)
      : null;

  if (
    req.query.academic_year_id !== undefined &&
    String(req.query.academic_year_id).trim() !== '' &&
    !academicYearId
  ) {
    return res.status(400).json({ error: 'academic_year_id must be a positive integer' });
  }
  if (batchIdFilter && !isValidUuid(batchIdFilter)) {
    return res.status(400).json({ error: 'batch_id must be a valid UUID' });
  }

  const { limit, offset } = parsePagination(req.query);
  const page = Math.floor(offset / limit) + 1;

  const values = [];
  const conditions = ['s.deleted_at IS NULL'];

  if (queryText) {
    values.push(`%${queryText}%`);
    const idx = values.length;
    conditions.push(`(s.name ILIKE $${idx} OR s.student_id ILIKE $${idx})`);
  }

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

  appendEntityFilterCondition(values, conditions, {
    filterValue: classFilter,
    academicYearId,
    tableName: 'public.passed',
    alias: 'p_cls',
    joinSql: `
      LEFT JOIN public.classes cl_cls
        ON cl_cls.id = p_cls.class_id
       AND cl_cls.deleted_at IS NULL
    `,
    idColumn: 'p_cls.class_id',
    nameColumn: 'cl_cls.name',
  });

  if (batchIdFilter) {
    values.push(batchIdFilter);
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
          AND p_bat.batch_id = $${batchIdx}::uuid
      )
    `);
  }

  values.push(limit + 1);
  const limitParamIdx = values.length;

  values.push(offset);
  const offsetParamIdx = values.length;

  try {
    const { rows } = await pool.query(
      `
      SELECT
        s.id,
        s.student_id AS student_code,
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
              'last_updated', say.last_updated,
              'class_id', cl.id,
              'class_name', cl.name,
              'batch_id', b.id,
              'batch_name', b.name,
              'medium', p.medium
            )
          ) FILTER (WHERE say.id IS NOT NULL),
          '[]'::json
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
      LEFT JOIN public.batch b
        ON b.id = p.batch_id
       AND b.deleted_at IS NULL
      WHERE ${conditions.join(' AND ')}
      GROUP BY s.id, s.student_id, s.name, s.father_name, s.created_at
      ORDER BY s.name ASC, s.id ASC
      LIMIT $${limitParamIdx}
      OFFSET $${offsetParamIdx};
      `,
      values
    );

    const has_next = rows.length > limit;
    const has_prev = offset > 0;
    const students = has_next ? rows.slice(0, limit) : rows;

    return res.json({
      page,
      limit,
      offset,
      max_limit: PAGINATION.MAX_LIMIT,
      count: students.length,
      has_next,
      has_prev,
      filters: {
        q: queryText,
        contact: contactFilter,
        fathername: fatherNameFilter,
        class: classFilter,
        batch_id: batchIdFilter,
        academic_year_id: academicYearId,
      },
      students,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// GET /api/students/:student_id/:academic_year_id — UI detail view for one academic year
router.get('/:student_id/:academic_year_id', async (req, res, next) => {
  const { student_id } = req.params;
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
        s.student_id AS student_code,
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
        s.student_id,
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
      pool.query(
        `
        SELECT
          p.class_id,
          cl.name AS class_name,
          p.batch_id,
          b.name AS batch_name,
          b.start_at AS batch_start_at,
          b.end_at AS batch_end_at,
          p.medium,
          p.doa,
          p.doc,
          p.note
        FROM public.passed p
        LEFT JOIN public.classes cl
          ON cl.id = p.class_id
         AND cl.deleted_at IS NULL
        LEFT JOIN public.batch b
          ON b.id = p.batch_id
         AND b.deleted_at IS NULL
        WHERE p.student_academic_year_id = $1
          AND p.deleted_at IS NULL
        ORDER BY cl.name ASC NULLS LAST;
        `,
        [sayId]
      ),

      pool.query(
        `
        SELECT DISTINCT ON (st.subject_id)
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
        ORDER BY st.subject_id, cl.name ASC NULLS LAST;
        `,
        [sayId, academicYearId]
      ),

      pool.query(
        `
        SELECT
          fr.status AS fee_receipt_status,
          fr.subject_id,
          sub.name AS subject_name,
          r.id AS receipt_id,
          BTRIM(r.receipt_id) AS receipt_code,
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
        ORDER BY r.date DESC, BTRIM(r.receipt_id) DESC;
        `,
        [sayId]
      ),
    ]);

    const activeMonthlyFee = subjectsRes.rows
      .filter((item) => item.status === 'active')
      .reduce((sum, item) => sum + Number(item.amount_decided || 0), 0);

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
    const currentBalance =
      receiptsRes.rows.length > 0 ? Number(receiptsRes.rows[0].balanced || 0) : 0;

    return res.json({
      student: {
        id: enrollment.student_id,
        student_code: enrollment.student_code,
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
        active_monthly_fee: Number(activeMonthlyFee.toFixed(2)),
        total_standard_fee: Number(totalStandardFee.toFixed(2)),
        total_amount_decided: Number(totalDecided.toFixed(2)),
        total_amount_paid: Number(totalPaid.toFixed(2)),
        current_balance: Number(currentBalance.toFixed(2)),
      },
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// GET /api/students/:student_id — Student profile, all academic years, and receipts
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
        s.student_id AS student_code,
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
      GROUP BY s.id, s.student_id, s.name, s.father_name, s.created_at;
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
              'fee_receipt_status', fr.status,
              'subject_id', fr.subject_id,
              'subject_name', sub.name,
              'receipt_id', r.id,
              'receipt_code', BTRIM(r.receipt_id),
              'date', r.date,
              'from_to', r.from_to,
              'amount_paid', r.amount_paid,
              'balanced', r.balanced,
              'received_by', r.received_by,
              'note', r.note
            )
          ) FILTER (WHERE fr.receipt_id IS NOT NULL AND r.id IS NOT NULL),
          '[]'::json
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
        student_code: row.student_code,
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

// GET /api/students/:academic_year_id — Paginated roster for a single academic year
router.get('/:academic_year_id', async (req, res) => {
  const academicYearId = parsePositiveInt(req.params.academic_year_id);
  if (!academicYearId) {
    return res.status(400).json({ error: 'Valid positive integer academic_year_id is required' });
  }

  const classFilter = cleanText(req.query.class ?? req.query.class_id);
  const subjectFilter = cleanText(req.query.subject ?? req.query.subject_id);
  const batchIdFilter = cleanText(req.query.batch_id);
  const statusFilter = cleanText(req.query.status)?.toLowerCase() ?? null;

  if (batchIdFilter && !isValidUuid(batchIdFilter)) {
    return res.status(400).json({ error: 'batch_id must be a valid UUID' });
  }

  const { limit, offset } = parsePagination(req.query);
  const page = Math.floor(offset / limit) + 1;

  const values = [academicYearId];
  const conditions = [
    's.deleted_at IS NULL',
    'say.deleted_at IS NULL',
    'say.academic_year_id = $1',
  ];

  if (statusFilter && ['active', 'inactive', 'complete'].includes(statusFilter)) {
    values.push(statusFilter);
    conditions.push(`say.status = $${values.length}::public.status_type`);
  }

  if (classFilter) {
    values.push(`%${classFilter}%`);
    const likeIdx = values.length;
    if (isValidUuid(classFilter)) {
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
            AND (p_cls.class_id = $${exactIdx}::uuid OR cl_cls.name ILIKE $${likeIdx})
        )
      `);
    } else {
      conditions.push(`
        EXISTS (
          SELECT 1
          FROM public.passed p_cls
          LEFT JOIN public.classes cl_cls
            ON cl_cls.id = p_cls.class_id
           AND cl_cls.deleted_at IS NULL
          WHERE p_cls.student_academic_year_id = say.id
            AND p_cls.deleted_at IS NULL
            AND cl_cls.name ILIKE $${likeIdx}
        )
      `);
    }
  }

  if (subjectFilter) {
    values.push(`%${subjectFilter}%`);
    const likeIdx = values.length;
    if (isValidUuid(subjectFilter)) {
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
            AND (st_sub.subject_id = $${exactIdx}::uuid OR sub_sub.name ILIKE $${likeIdx})
        )
      `);
    } else {
      conditions.push(`
        EXISTS (
          SELECT 1
          FROM public.studies st_sub
          LEFT JOIN public.subjects sub_sub
            ON sub_sub.id = st_sub.subject_id
           AND sub_sub.deleted_at IS NULL
          WHERE st_sub.student_academic_year_id = say.id
            AND st_sub.deleted_at IS NULL
            AND sub_sub.name ILIKE $${likeIdx}
        )
      `);
    }
  }

  if (batchIdFilter) {
    values.push(batchIdFilter);
    conditions.push(`
      EXISTS (
        SELECT 1
        FROM public.passed p_bat
        WHERE p_bat.student_academic_year_id = say.id
          AND p_bat.deleted_at IS NULL
          AND p_bat.batch_id = $${values.length}::uuid
      )
    `);
  }

  values.push(limit + 1);
  const limitParamIdx = values.length;

  values.push(offset);
  const offsetParamIdx = values.length;

  try {
    const { rows } = await pool.query(
      `
      SELECT
        s.id,
        s.student_id AS student_code,
        s.name,
        s.father_name,
        say.id AS student_academic_year_id,
        say.academic_year_id,
        ay.year AS academic_year,
        say.status,
        say.last_updated,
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
              'status', st.status,
              'amount_decided', st.amount_decided
            )
          ) FILTER (WHERE st.subject_id IS NOT NULL),
          '[]'::json
        ) AS subjects,
        COALESCE(
          JSON_AGG(
            DISTINCT JSONB_BUILD_OBJECT(
              'class_id', cl.id,
              'class_name', cl.name,
              'batch_id', b.id,
              'batch_name', b.name,
              'medium', p.medium
            )
          ) FILTER (WHERE p.class_id IS NOT NULL),
          '[]'::json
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
      LEFT JOIN public.batch b
        ON b.id = p.batch_id
       AND b.deleted_at IS NULL
      WHERE ${conditions.join(' AND ')}
      GROUP BY
        s.id,
        s.student_id,
        s.name,
        s.father_name,
        say.id,
        say.academic_year_id,
        ay.year,
        say.status,
        say.last_updated
      ORDER BY s.name ASC, s.id ASC
      LIMIT $${limitParamIdx}
      OFFSET $${offsetParamIdx};
      `,
      values
    );

    const has_next = rows.length > limit;
    const has_prev = offset > 0;
    const students = has_next ? rows.slice(0, limit) : rows;

    return res.json({
      academic_year_id: academicYearId,
      page,
      limit,
      offset,
      max_limit: PAGINATION.MAX_LIMIT,
      count: students.length,
      has_next,
      has_prev,
      filters: {
        class: classFilter,
        subject: subjectFilter,
        batch_id: batchIdFilter,
        status: statusFilter,
      },
      students,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
