import { Router } from 'express';
import { pool } from '../../config/db.js';

const router = Router();

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_STATUSES = new Set(['active', 'close', 'complete']);

function hasOwn(obj, key) {
  return obj !== null && obj !== undefined && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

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

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parsePositiveInt(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseTimestamp(value) {
  if (value === undefined) return { valid: true, value: undefined };
  if (value === null) return { valid: false, value: null };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { valid: false, value: null };
  return { valid: true, value: date.toISOString() };
}

// {
//   "student_id": "ad62c2b9-826d-4d14-93e5-9e835452bc8b",
//   "academic_year_id": 2526,
//   "date": "2026-12-15T21:47:00+05:30",
//   "from_to": "Rajesh Sharma",
//   "amount_paid": 2500.00,
//   "received_by": "Mukesh Kumar",
//   "note": "First installment"
// }


// POST /api/receipts — Create receipt & snapshot student's subject statuses in fee_receipt
router.post('/', async (req, res) => {
  const body = req.body ?? {};

  const studentId = cleanText(body.student_id);
  const academicYearId = parsePositiveInt(body.academic_year_id);
  const sayIdInput = cleanText(body.student_academic_year_id);

  const dateParsed = parseTimestamp(body.date);
  const fromTo = cleanText(body.from_to);
  const receivedBy = cleanText(body.received_by);
  const note = cleanText(body.note);

  const amountPaid = hasOwn(body, 'amount_paid') ? Number(body.amount_paid) : NaN;
  const hasExplicitBalanced = hasOwn(body, 'balanced') && body.balanced !== null;
  const explicitBalanced = hasExplicitBalanced ? Number(body.balanced) : undefined;

  // Validate enrollment identifier: either student_academic_year_id OR (student_id + academic_year_id)
  if (!sayIdInput && (!studentId || !academicYearId)) {
    return res.status(400).json({
      error: 'Provide either student_academic_year_id OR both student_id and academic_year_id',
    });
  }
  if (sayIdInput && !UUID_REGEX.test(sayIdInput)) {
    return res.status(400).json({ error: 'student_academic_year_id must be a valid UUID' });
  }
  if (studentId && !UUID_REGEX.test(studentId)) {
    return res.status(400).json({ error: 'student_id must be a valid UUID' });
  }
  if (hasOwn(body, 'academic_year_id') && !academicYearId) {
    return res.status(400).json({ error: 'academic_year_id must be a positive integer' });
  }
  if (!dateParsed.valid) {
    return res.status(400).json({ error: 'date must be a valid ISO timestamp' });
  }
  if (!Number.isFinite(amountPaid) || amountPaid <= 0) {
    return res.status(400).json({ error: 'amount_paid must be a positive number' });
  }
  if (hasExplicitBalanced && !Number.isFinite(explicitBalanced)) {
    return res.status(400).json({ error: 'balanced must be a valid number' });
  }
  if (!fromTo) {
    return res.status(400).json({ error: 'from_to (payer/recipient name) is required' });
  }
  if (!receivedBy) {
    return res.status(400).json({ error: 'received_by is required' });
  }

  // Optional custom subject snapshot override list
  const hasCustomSubjects = hasOwn(body, 'subjects');
  let customSubjects = [];
  if (hasCustomSubjects) {
    if (!Array.isArray(body.subjects) || body.subjects.length === 0) {
      return res.status(400).json({ error: 'subjects must be a non-empty array when provided' });
    }
    const seen = new Set();
    for (const item of body.subjects) {
      if (!item || typeof item !== 'object') {
        return res.status(400).json({ error: 'Each item in subjects must be an object' });
      }
      const subId = cleanText(item.subject_id);
      const subStatus = hasOwn(item, 'status')
        ? cleanText(item.status)?.toLowerCase()
        : undefined;

      if (!subId || !UUID_REGEX.test(subId)) {
        return res.status(400).json({ error: 'Each subject item requires a valid subject_id UUID' });
      }
      if (subStatus !== undefined && (!subStatus || !ALLOWED_STATUSES.has(subStatus))) {
        return res.status(400).json({
          error: `Invalid subject status "${item.status}". Allowed values: active, close, complete`,
        });
      }
      if (seen.has(subId)) {
        return res.status(400).json({ error: `Duplicate subject_id in subjects: ${subId}` });
      }
      seen.add(subId);
      customSubjects.push({ subjectId: subId, status: subStatus });
    }
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // 1. Resolve active student_in_academic_year record
    const enrollmentRes = sayIdInput
      ? await client.query(
          `
          SELECT
            say.id AS student_academic_year_id,
            say.student_id,
            s.name AS student_name,
            s.father_name,
            say.academic_year_id,
            ay.year AS academic_year,
            say.status AS enrollment_status
          FROM public.students_in_academic_year say
          INNER JOIN public.students s
            ON s.id = say.student_id
           AND s.deleted_at IS NULL
          LEFT JOIN public.academic_year ay
            ON ay.id = say.academic_year_id
           AND ay.deleted_at IS NULL
          WHERE say.id = $1
            AND say.deleted_at IS NULL;
          `,
          [sayIdInput]
        )
      : await client.query(
          `
          SELECT
            say.id AS student_academic_year_id,
            say.student_id,
            s.name AS student_name,
            s.father_name,
            say.academic_year_id,
            ay.year AS academic_year,
            say.status AS enrollment_status
          FROM public.students_in_academic_year say
          INNER JOIN public.students s
            ON s.id = say.student_id
           AND s.deleted_at IS NULL
          LEFT JOIN public.academic_year ay
            ON ay.id = say.academic_year_id
           AND ay.deleted_at IS NULL
          WHERE say.student_id = $1
            AND say.academic_year_id = $2
            AND say.deleted_at IS NULL;
          `,
          [studentId, academicYearId]
        );

    if (enrollmentRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        error: 'Active student enrollment not found for the specified academic year',
      });
    }

    const enrollment = enrollmentRes.rows[0];
    const sayId = enrollment.student_academic_year_id;

    // 2. Fetch student's subjects & current statuses from public.studies
    const studiesRes = await client.query(
      `
      SELECT
        st.subject_id,
        sub.name AS subject_name,
        st.status,
        st.amount_decided
      FROM public.studies st
      LEFT JOIN public.subjects sub
        ON sub.id = st.subject_id
       AND sub.deleted_at IS NULL
      WHERE st.student_academic_year_id = $1
        AND st.deleted_at IS NULL
      ORDER BY sub.name ASC NULLS LAST;
      `,
      [sayId]
    );

    if (studiesRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'Student has no enrolled subjects in studies for this academic year',
      });
    }

    const studiesBySubject = new Map(
      studiesRes.rows.map((row) => [row.subject_id, row])
    );

    // Determine exact subject snapshot rows to write into public.fee_receipt
    let snapshotRows = [];
    if (hasCustomSubjects) {
      for (const item of customSubjects) {
        const studyRow = studiesBySubject.get(item.subjectId);
        if (!studyRow) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: `subject_id ${item.subjectId} is not enrolled in studies for this academic year`,
          });
        }
        snapshotRows.push({
          subject_id: item.subjectId,
          subject_name: studyRow.subject_name,
          status: item.status ?? studyRow.status,
        });
      }
    } else {
      snapshotRows = studiesRes.rows.map((row) => ({
        subject_id: row.subject_id,
        subject_name: row.subject_name,
        status: row.status,
      }));
    }

    // 3. Calculate balance if not explicitly passed
    let finalBalanced = explicitBalanced;
    const totalDecided = studiesRes.rows.reduce(
      (sum, row) => sum + Number(row.amount_decided || 0),
      0
    );

    const prevPaidRes = await client.query(
      `
      SELECT COALESCE(SUM(DISTINCT r.amount_paid), 0) AS total_previous_paid
      FROM public.fee_receipt fr
      INNER JOIN public.receipts r
        ON r.id = fr.receipt_id
       AND r.deleted_at IS NULL
      WHERE fr.student_academic_year_id = $1
        AND fr.deleted_at IS NULL;
      `,
      [sayId]
    );
    const previousPaid = Number(prevPaidRes.rows[0]?.total_previous_paid || 0);

    if (!hasExplicitBalanced) {
      finalBalanced = Number((totalDecided - (previousPaid + amountPaid)).toFixed(2));
    }

    // 4. Insert receipt into public.receipts
    const receiptRes = await client.query(
      `
      INSERT INTO public.receipts (
        date,
        from_to,
        amount_paid,
        balanced,
        received_by,
        note
      )
      VALUES (
        COALESCE($1::timestamptz, NOW()),
        $2,
        $3,
        $4,
        $5,
        $6
      )
      RETURNING id, date, from_to, amount_paid, balanced, received_by, note;
      `,
      [dateParsed.value ?? null, fromTo, amountPaid, finalBalanced, receivedBy, note]
    );
    const receipt = receiptRes.rows[0];

    // 5. Batch-insert subject status snapshots into public.fee_receipt
    const frValues = [];
    const frPlaceholders = snapshotRows.map((snap, idx) => {
      frValues.push(sayId, receipt.id, snap.subject_id, snap.status);
      const b = idx * 4;
      return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}::public.status_type)`;
    });

    const frInsertRes = await client.query(
      `
      INSERT INTO public.fee_receipt (
        student_academic_year_id,
        receipt_id,
        subject_id,
        status
      )
      VALUES ${frPlaceholders.join(', ')}
      RETURNING id AS fee_receipt_id, subject_id, status;
      `,
      frValues
    );

    const nameBySubjectId = new Map(
      snapshotRows.map((snap) => [snap.subject_id, snap.subject_name])
    );

    await client.query('COMMIT');

    return res.status(201).json({
      receipt,
      student: {
        student_id: enrollment.student_id,
        name: enrollment.student_name,
        father_name: enrollment.father_name,
        student_academic_year_id: enrollment.student_academic_year_id,
        academic_year_id: enrollment.academic_year_id,
        academic_year: enrollment.academic_year,
        enrollment_status: enrollment.enrollment_status,
      },
      subject_snapshots: frInsertRes.rows.map((row) => ({
        fee_receipt_id: row.fee_receipt_id,
        subject_id: row.subject_id,
        subject_name: nameBySubjectId.get(row.subject_id) ?? null,
        status: row.status,
      })),
      fee_summary: {
        total_amount_decided: Number(totalDecided.toFixed(2)),
        previous_amount_paid: Number(previousPaid.toFixed(2)),
        current_amount_paid: Number(amountPaid.toFixed(2)),
        total_amount_paid: Number((previousPaid + amountPaid).toFixed(2)),
        remaining_balance: Number((totalDecided - (previousPaid + amountPaid)).toFixed(2)),
      },
    });
  } catch (err) {
    await client.query('ROLLBACK');
    return res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// This endpoint cover multiple and single receipt cases:
// GET /api/receipts — Paginated receipts with required academic_year_id
router.get('/', async (req, res) => {
  const { receipt_id, student_id, academic_year_id, page, limit } = req.query ?? {};

  const parsedAcademicYearId = parsePositiveInt(academic_year_id);
  if (!parsedAcademicYearId) {
    return res.status(400).json({
      error: 'academic_year_id query parameter is required and must be a positive integer',
    });
  }

  const parsedPage = parseBoundedInt(page, DEFAULT_PAGE);
  if (!parsedPage) {
    return res.status(400).json({
      error: 'page must be a positive integer',
    });
  }

  const parsedLimit = parseBoundedInt(limit, DEFAULT_LIMIT, MAX_LIMIT);
  if (!parsedLimit) {
    return res.status(400).json({
      error: `limit must be a positive integer between 1 and ${MAX_LIMIT}`,
    });
  }

  const conditions = [
    'r.deleted_at IS NULL',
    'fr.deleted_at IS NULL',
    'say.academic_year_id = $1',
  ];
  const params = [parsedAcademicYearId];

  if (receipt_id !== undefined && String(receipt_id).trim() !== '') {
    const cleanReceiptId = String(receipt_id).trim();
    if (!UUID_REGEX.test(cleanReceiptId)) {
      return res.status(400).json({ error: 'receipt_id must be a valid UUID' });
    }
    params.push(cleanReceiptId);
    conditions.push(`r.id = $${params.length}`);
  }

  if (student_id !== undefined && String(student_id).trim() !== '') {
    const cleanStudentId = String(student_id).trim();
    if (!UUID_REGEX.test(cleanStudentId)) {
      return res.status(400).json({ error: 'student_id must be a valid UUID' });
    }
    params.push(cleanStudentId);
    conditions.push(`say.student_id = $${params.length}`);
  }

  const offset = (parsedPage - 1) * parsedLimit;
  params.push(parsedLimit, offset);
  const limitParamIdx = params.length - 1;
  const offsetParamIdx = params.length;

  try {
    const { rows } = await pool.query(
      `
      SELECT
        r.id AS receipt_id,
        r.date,
        r.from_to,
        r.amount_paid,
        r.balanced,
        r.received_by,
        r.note,
        say.id AS student_academic_year_id,
        say.student_id,
        s.name AS student_name,
        s.father_name,
        say.academic_year_id,
        ay.year AS academic_year,
        say.status AS enrollment_status,
        COALESCE(
          JSON_AGG(
            JSON_BUILD_OBJECT(
              'fee_receipt_id', fr.id,
              'subject_id', fr.subject_id,
              'subject_name', sub.name,
              'status', fr.status
            )
            ORDER BY sub.name ASC NULLS LAST, fr.id ASC
          ) FILTER (WHERE fr.id IS NOT NULL),
          '[]'::json
        ) AS subject_snapshots,
        COUNT(*) OVER()::int AS total_count
      FROM public.receipts r
      INNER JOIN public.fee_receipt fr
        ON fr.receipt_id = r.id
      INNER JOIN public.students_in_academic_year say
        ON say.id = fr.student_academic_year_id
       AND say.deleted_at IS NULL
      INNER JOIN public.students s
        ON s.id = say.student_id
       AND s.deleted_at IS NULL
      LEFT JOIN public.academic_year ay
        ON ay.id = say.academic_year_id
       AND ay.deleted_at IS NULL
      LEFT JOIN public.subjects sub
        ON sub.id = fr.subject_id
       AND sub.deleted_at IS NULL
      WHERE ${conditions.join(' AND ')}
      GROUP BY
        r.id,
        r.date,
        r.from_to,
        r.amount_paid,
        r.balanced,
        r.received_by,
        r.note,
        say.id,
        say.student_id,
        s.name,
        s.father_name,
        say.academic_year_id,
        ay.year,
        say.status
      ORDER BY r.date DESC, r.id DESC
      LIMIT $${limitParamIdx}
      OFFSET $${offsetParamIdx};
      `,
      params
    );

    const total = rows.length > 0 ? rows[0].total_count : 0;
    const totalPages = total === 0 ? 0 : Math.ceil(total / parsedLimit);

    const receipts = rows.map((row) => ({
      receipt_id: row.receipt_id,
      date: row.date,
      from_to: row.from_to,
      amount_paid: Number(row.amount_paid),
      balanced: row.balanced !== null ? Number(row.balanced) : null,
      received_by: row.received_by,
      note: row.note,
      student: {
        student_id: row.student_id,
        name: row.student_name,
        father_name: row.father_name,
        student_academic_year_id: row.student_academic_year_id,
        academic_year_id: row.academic_year_id,
        academic_year: row.academic_year,
        enrollment_status: row.enrollment_status,
      },
      subject_snapshots: row.subject_snapshots,
    }));

    return res.json({
      page: parsedPage,
      limit: parsedLimit,
      count: receipts.length,
      total,
      total_pages: totalPages,
      has_next: parsedPage < totalPages,
      has_prev: parsedPage > 1,
      filters: {
        academic_year_id: parsedAcademicYearId,
        receipt_id: receipt_id ? String(receipt_id).trim() : null,
        student_id: student_id ? String(student_id).trim() : null,
      },
      receipts,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});


export default router;