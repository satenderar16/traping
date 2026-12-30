import { Router } from 'express';
import { pool } from '../../config/db.js';
import {
  RECEIPT_ID_REGEX,
  isValidUuid,
  PAGINATION,
  parsePagination,
} from '../../config/constants.js';

const router = Router();

const MAX_CODE_RETRIES = 5;

function hasOwn(obj, key) {
  return (
    obj !== null &&
    obj !== undefined &&
    Object.prototype.hasOwnProperty.call(obj, key) &&
    obj[key] !== undefined
  );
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

function isValidReceiptCode(value) {
  return typeof value === 'string' && RECEIPT_ID_REGEX.test(value.trim());
}

function formatYearPrefix(academicYearId) {
  const yearStr = String(academicYearId).trim();
  if (!/^\d{4}$/.test(yearStr)) {
    const err = new Error('academic_year_id must be a 4-digit integer (e.g. 2627)');
    err.status = 400;
    throw err;
  }
  return yearStr;
}

function handlePgError(res, err) {
  if (err?.status) {
    return res.status(err.status).json({ error: err.message });
  }
  if (err.code === '23505') {
    return res.status(409).json({
      error: 'A receipt with this receipt_code already exists',
    });
  }
  if (err.code === '23503' || err.code === '23514' || err.code === '22P02') {
    return res.status(400).json({
      error: 'Invalid reference, format, or constraint violation',
      detail: err.detail || err.message,
    });
  }
  return res.status(500).json({ error: err.message });
}

async function resolveNextReceiptCode(client, academicYearId) {
  const yearPrefix = formatYearPrefix(academicYearId);
  const codePattern = `^${yearPrefix}[0-9]{4}$`;
  const firstEntryCode = `${yearPrefix}0000`;
  const maxYearCode = BigInt(`${yearPrefix}9999`);

  const baseParams = [academicYearId, codePattern];
  const baseSelect = `
    SELECT
      r.id AS receipt_id,
      BTRIM(r.receipt_id) AS receipt_code,
      r.date
    FROM public.receipts r
    INNER JOIN public.fee_receipt fr
      ON fr.receipt_id = r.id
    INNER JOIN public.students_in_academic_year say
      ON say.id = fr.student_academic_year_id
    WHERE r.deleted_at IS NULL
      AND fr.deleted_at IS NULL
      AND say.deleted_at IS NULL
      AND say.academic_year_id = $1
      AND BTRIM(r.receipt_id) ~ $2
  `;

  // 1. Latest receipt in this academic year by date
  const latestRes = await client.query(
    `${baseSelect} ORDER BY r.date DESC, r.id DESC LIMIT 1;`,
    baseParams
  );

  let source = 'latest';
  let candidate = latestRes.rows[0] ?? null;

  // 2. Fallback to first entry of this academic year if latest is absent
  if (!candidate) {
    const firstRes = await client.query(
      `${baseSelect} ORDER BY r.date ASC, r.id ASC LIMIT 1;`,
      baseParams
    );
    if (firstRes.rows.length > 0) {
      source = 'first_fallback';
      candidate = firstRes.rows[0];
    } else {
      source = 'initial';
    }
  }

  const lastReceiptCode = candidate ? candidate.receipt_code : null;
  const baseForNext = lastReceiptCode ?? firstEntryCode;
  const nextBigInt = BigInt(baseForNext) + 1n;

  if (nextBigInt > maxYearCode) {
    const err = new Error(`Receipt code sequence exhausted for academic year ${yearPrefix}`);
    err.status = 409;
    throw err;
  }

  return {
    academicYearId: Number(yearPrefix),
    format: `${yearPrefix}0000`,
    source,
    lastReceiptCode,
    lastReceiptDate: candidate ? candidate.date : null,
    nextReceiptCode: nextBigInt.toString().padStart(8, '0'),
  };
}

// GET /receipts/next-code — Latest receipt in academic year by date (fallback: first entry of year)
// IMPORTANT: Must remain above router.get('/:id', ...)
router.get('/next-code', async (req, res) => {
  const rawAcademicYearId = String(req.query?.academic_year_id ?? '').trim();
  const academicYearId = parsePositiveInt(rawAcademicYearId);

  if (!academicYearId || !/^\d{4}$/.test(rawAcademicYearId)) {
    return res.status(400).json({
      error: 'academic_year_id query parameter is required and must be a 4-digit integer (e.g. 2627)',
    });
  }

  const client = await pool.connect();
  try {
    const info = await resolveNextReceiptCode(client, academicYearId);
    return res.json({
      academic_year_id: info.academicYearId,
      format: info.format,
      source: info.source,
      last_receipt_code: info.lastReceiptCode,
      last_receipt_date: info.lastReceiptDate,
      next_receipt_code: info.nextReceiptCode,
    });
  } catch (err) {
    return handlePgError(res, err);
  } finally {
    client.release();
  }
});

// POST /receipts — Create immutable monthly receipt (server generates receipt_code, id, and date)
router.post('/', async (req, res) => {
  const body = req.body ?? {};

  const studentId = cleanText(body.student_id);
  const academicYearId = parsePositiveInt(body.academic_year_id);
  const sayIdInput = cleanText(body.student_academic_year_id);

  const fromTo = cleanText(body.from_to);
  const receivedBy = cleanText(body.received_by);
  const note = cleanText(body.note);

  const amountPaid = hasOwn(body, 'amount_paid') ? Number(body.amount_paid) : NaN;
  const hasExplicitBalanced = hasOwn(body, 'balanced') && body.balanced !== null;
  const explicitBalanced = hasExplicitBalanced ? Number(body.balanced) : undefined;

  const hasMonthlyFee = hasOwn(body, 'monthly_fee') && body.monthly_fee !== null;
  const explicitMonthlyFee = hasMonthlyFee ? Number(body.monthly_fee) : undefined;

  if (!sayIdInput && (!studentId || !academicYearId)) {
    return res.status(400).json({
      error: 'Provide either student_academic_year_id OR both student_id and academic_year_id',
    });
  }
  if (sayIdInput && !isValidUuid(sayIdInput)) {
    return res.status(400).json({ error: 'student_academic_year_id must be a valid UUID' });
  }
  if (studentId && !isValidUuid(studentId)) {
    return res.status(400).json({ error: 'student_id must be a valid UUID' });
  }
  if (hasOwn(body, 'academic_year_id') && !academicYearId) {
    return res.status(400).json({ error: 'academic_year_id must be a positive integer' });
  }
  if (!Number.isFinite(amountPaid) || amountPaid <= 0) {
    return res.status(400).json({ error: 'amount_paid must be a positive number' });
  }
  if (hasExplicitBalanced && !Number.isFinite(explicitBalanced)) {
    return res.status(400).json({ error: 'balanced must be a valid number' });
  }
  if (hasMonthlyFee && (!Number.isFinite(explicitMonthlyFee) || explicitMonthlyFee < 0)) {
    return res.status(400).json({ error: 'monthly_fee must be a non-negative number' });
  }
  if (!fromTo) {
    return res.status(400).json({ error: 'from_to (payer/recipient name) is required' });
  }
  if (!receivedBy) {
    return res.status(400).json({ error: 'received_by is required' });
  }

  const client = await pool.connect();

  try {
    for (let attempt = 0; attempt < MAX_CODE_RETRIES; attempt += 1) {
      await client.query('BEGIN');

      try {
        // 1. Resolve active student_in_academic_year record
        const enrollmentRes = sayIdInput
          ? await client.query(
              `
              SELECT
                say.id AS student_academic_year_id,
                say.student_id,
                s.student_id AS student_code,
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
                s.student_id AS student_code,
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

        // 2. Fetch enrolled subjects from public.studies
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

        // 3. Carry forward previous receipt's balanced amount (0 on first receipt)
        const prevReceiptRes = await client.query(
          `
          SELECT r.balanced
          FROM public.receipts r
          INNER JOIN public.fee_receipt fr
            ON fr.receipt_id = r.id
           AND fr.deleted_at IS NULL
          WHERE fr.student_academic_year_id = $1
            AND r.deleted_at IS NULL
          ORDER BY r.date DESC, r.id DESC
          LIMIT 1;
          `,
          [sayId]
        );

        const previousBalance =
          prevReceiptRes.rows.length > 0 ? Number(prevReceiptRes.rows[0].balanced || 0) : 0;

        const studiesDecidedTotal = studiesRes.rows.reduce(
          (sum, row) => sum + Number(row.amount_decided || 0),
          0
        );
        const monthlyFee = hasMonthlyFee ? explicitMonthlyFee : studiesDecidedTotal;
        const totalDue = Number((previousBalance + monthlyFee).toFixed(2));

        const finalBalanced = hasExplicitBalanced
          ? explicitBalanced
          : Number((totalDue - amountPaid).toFixed(2));

        // 4. Server-generate next receipt_code for the enrollment's academic year
        const codeInfo = await resolveNextReceiptCode(client, enrollment.academic_year_id);

        // 5. Insert receipt (auto-UUID id, generated 8-digit receipt_id, server NOW() date)
        const receiptRes = await client.query(
          `
          INSERT INTO public.receipts (
            receipt_id,
            date,
            from_to,
            amount_paid,
            balanced,
            received_by,
            note
          )
          VALUES ($1, NOW(), $2, $3, $4, $5, $6)
          RETURNING id AS receipt_id, BTRIM(receipt_id) AS receipt_code, date, from_to, amount_paid, balanced, received_by, note;
          `,
          [codeInfo.nextReceiptCode, fromTo, amountPaid, finalBalanced, receivedBy, note]
        );
        const receipt = receiptRes.rows[0];

        // 6. Insert single fee_receipt row (matches composite PK (student_academic_year_id, receipt_id))
        const primarySubject = studiesRes.rows[0];
        const frInsertRes = await client.query(
          `
          INSERT INTO public.fee_receipt (
            student_academic_year_id,
            receipt_id,
            subject_id,
            status
          )
          VALUES ($1, $2, $3, $4::public.status_type)
          RETURNING student_academic_year_id, receipt_id, subject_id, status;
          `,
          [sayId, receipt.receipt_id, primarySubject.subject_id, primarySubject.status]
        );

        const frRow = frInsertRes.rows[0];

        await client.query('COMMIT');

        return res.status(201).json({
          receipt: {
            receipt_id: receipt.receipt_id,
            receipt_code: receipt.receipt_code,
            date: receipt.date,
            from_to: receipt.from_to,
            amount_paid: Number(receipt.amount_paid),
            balanced: receipt.balanced !== null ? Number(receipt.balanced) : null,
            received_by: receipt.received_by,
            note: receipt.note,
          },
          student: {
            id: enrollment.student_id,
            student_id: enrollment.student_code,
            name: enrollment.student_name,
            father_name: enrollment.father_name,
            student_academic_year_id: enrollment.student_academic_year_id,
            academic_year_id: enrollment.academic_year_id,
            academic_year: enrollment.academic_year,
            enrollment_status: enrollment.enrollment_status,
          },
          subject_snapshot: {
            subject_id: frRow.subject_id,
            subject_name: primarySubject.subject_name ?? null,
            status: frRow.status,
          },
          enrolled_subjects: studiesRes.rows.map((row) => ({
            subject_id: row.subject_id,
            subject_name: row.subject_name ?? null,
            status: row.status,
            amount_decided: Number(row.amount_decided || 0),
          })),
          fee_summary: {
            previous_balance: Number(previousBalance.toFixed(2)),
            monthly_fee: Number(monthlyFee.toFixed(2)),
            total_due: totalDue,
            amount_paid: Number(amountPaid.toFixed(2)),
            balanced: Number(finalBalanced.toFixed(2)),
          },
        });
      } catch (err) {
        await client.query('ROLLBACK');
        if (err.code === '23505' && attempt < MAX_CODE_RETRIES - 1) {
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    return handlePgError(res, err);
  } finally {
    client.release();
  }
});

// GET /receipts — Paginated receipts with required academic_year_id
router.get('/', async (req, res) => {
  const { receipt_code, student_id, academic_year_id } = req.query ?? {};

  const parsedAcademicYearId = parsePositiveInt(academic_year_id);
  if (!parsedAcademicYearId) {
    return res.status(400).json({
      error: 'academic_year_id query parameter is required and must be a positive integer',
    });
  }

  const { limit, offset } = parsePagination(req.query);

  const conditions = [
    'r.deleted_at IS NULL',
    'fr.deleted_at IS NULL',
    'say.academic_year_id = $1',
  ];
  const params = [parsedAcademicYearId];

  const cleanReceiptCode = cleanText(receipt_code);
  if (cleanReceiptCode) {
    if (!isValidReceiptCode(cleanReceiptCode)) {
      return res.status(400).json({ error: 'receipt_code must be an 8-digit number' });
    }
    params.push(cleanReceiptCode);
    conditions.push(`BTRIM(r.receipt_id) = $${params.length}`);
  }

  const cleanStudentId = cleanText(student_id);
  if (cleanStudentId) {
    if (!isValidUuid(cleanStudentId)) {
      return res.status(400).json({ error: 'student_id must be a valid UUID' });
    }
    params.push(cleanStudentId);
    conditions.push(`say.student_id = $${params.length}`);
  }

  params.push(limit, offset);
  const limitParamIdx = params.length - 1;
  const offsetParamIdx = params.length;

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
        say.student_id,
        s.student_id AS student_code,
        s.name AS student_name,
        s.father_name,
        say.academic_year_id,
        ay.year AS academic_year,
        say.status AS enrollment_status,
        fr.subject_id AS snapshot_subject_id,
        sub.name AS snapshot_subject_name,
        fr.status AS snapshot_status,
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
      ORDER BY r.date DESC, BTRIM(r.receipt_id) DESC
      LIMIT $${limitParamIdx}
      OFFSET $${offsetParamIdx};
      `,
      params
    );

    const total = rows.length > 0 ? rows[0].total_count : 0;
    const page = Math.floor(offset / limit) + 1;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    const receipts = rows.map((row) => ({
      receipt_id: row.receipt_id,
      receipt_code: row.receipt_code,
      date: row.date,
      from_to: row.from_to,
      amount_paid: Number(row.amount_paid),
      balanced: row.balanced !== null ? Number(row.balanced) : null,
      received_by: row.received_by,
      note: row.note,
      student: {
        id: row.student_id,
        student_id: row.student_code,
        name: row.student_name,
        father_name: row.father_name,
        student_academic_year_id: row.student_academic_year_id,
        academic_year_id: row.academic_year_id,
        academic_year: row.academic_year,
        enrollment_status: row.enrollment_status,
      },
      subject_snapshot: {
        subject_id: row.snapshot_subject_id,
        subject_name: row.snapshot_subject_name,
        status: row.snapshot_status,
      },
    }));

    return res.json({
      page,
      limit,
      offset,
      max_limit: PAGINATION.MAX_LIMIT,
      count: receipts.length,
      total,
      total_pages: totalPages,
      has_next: offset + receipts.length < total,
      has_prev: offset > 0,
      filters: {
        academic_year_id: parsedAcademicYearId,
        receipt_code: cleanReceiptCode,
        student_id: cleanStudentId,
      },
      receipts,
    });
  } catch (err) {
    return handlePgError(res, err);
  }
});

// GET /receipts/:id — Single receipt in full detail (accepts 8-digit receipt_code or UUID receipt_id)
router.get('/:id', async (req, res) => {
  const lookupId = cleanText(req.params.id);
  const isCodeLookup = lookupId && isValidReceiptCode(lookupId);
  const isUuidLookup = lookupId && isValidUuid(lookupId);

  if (!isCodeLookup && !isUuidLookup) {
    return res.status(400).json({
      error: 'receipt id must be an 8-digit receipt_code or a valid UUID',
    });
  }

  const whereClause = isCodeLookup
    ? 'BTRIM(r.receipt_id) = $1 AND r.deleted_at IS NULL'
    : 'r.id = $1::uuid AND r.deleted_at IS NULL';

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
        say.student_id,
        s.student_id AS student_code,
        s.name AS student_name,
        s.father_name,
        say.academic_year_id,
        ay.year AS academic_year,
        say.status AS enrollment_status,
        fr.subject_id AS snapshot_subject_id,
        sub.name AS snapshot_subject_name,
        fr.status AS snapshot_status
      FROM public.receipts r
      INNER JOIN public.fee_receipt fr
        ON fr.receipt_id = r.id
       AND fr.deleted_at IS NULL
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
      WHERE ${whereClause};
      `,
      [lookupId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Receipt not found' });
    }

    const row = rows[0];

    const summaryRes = await pool.query(
      `
      SELECT
        COALESCE((
          SELECT SUM(st.amount_decided)
          FROM public.studies st
          WHERE st.student_academic_year_id = $1
            AND st.deleted_at IS NULL
        ), 0) AS monthly_fee_decided,
        (
          SELECT r_prev.balanced
          FROM public.receipts r_prev
          INNER JOIN public.fee_receipt fr_prev
            ON fr_prev.receipt_id = r_prev.id
           AND fr_prev.deleted_at IS NULL
          WHERE fr_prev.student_academic_year_id = $1
            AND r_prev.deleted_at IS NULL
            AND r_prev.id <> $2::uuid
            AND r_prev.date <= $3::timestamptz
          ORDER BY r_prev.date DESC, r_prev.id DESC
          LIMIT 1
        ) AS previous_balance;
      `,
      [row.student_academic_year_id, row.receipt_id, row.date]
    );

    const monthlyDecided = Number(summaryRes.rows[0]?.monthly_fee_decided || 0);
    const prevBalRaw = summaryRes.rows[0]?.previous_balance;
    const previousBalance = prevBalRaw !== null && prevBalRaw !== undefined ? Number(prevBalRaw) : 0;
    const amountPaid = Number(row.amount_paid);
    const balanced = row.balanced !== null ? Number(row.balanced) : null;
    const totalDue = Number((previousBalance + monthlyDecided).toFixed(2));

    return res.json({
      receipt: {
        receipt_id: row.receipt_id,
        receipt_code: row.receipt_code,
        date: row.date,
        from_to: row.from_to,
        amount_paid: amountPaid,
        balanced,
        received_by: row.received_by,
        note: row.note,
      },
      student: {
        id: row.student_id,
        student_id: row.student_code,
        name: row.student_name,
        father_name: row.father_name,
        student_academic_year_id: row.student_academic_year_id,
        academic_year_id: row.academic_year_id,
        academic_year: row.academic_year,
        enrollment_status: row.enrollment_status,
      },
      subject_snapshot: {
        subject_id: row.snapshot_subject_id,
        subject_name: row.snapshot_subject_name,
        status: row.snapshot_status,
      },
      fee_summary: {
        previous_balance: Number(previousBalance.toFixed(2)),
        monthly_fee_decided: Number(monthlyDecided.toFixed(2)),
        total_due: totalDue,
        amount_paid: amountPaid,
        balanced,
      },
    });
  } catch (err) {
    return handlePgError(res, err);
  }
});

export default router;
