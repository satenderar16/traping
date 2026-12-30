const STRICT_POSITIVE_INT_REGEX = /^\d+$/;
const STRICT_NON_NEGATIVE_INT_REGEX = /^\d+$/;

function parseStrictPositiveInt(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!STRICT_POSITIVE_INT_REGEX.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function parseStrictNonNegativeInt(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!STRICT_NON_NEGATIVE_INT_REGEX.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) && num >= 0 ? num : null;
}

const DEFAULT_LIMIT =
  parseStrictPositiveInt(process.env.PAGINATION_DEFAULT_LIMIT) ?? 20;
const RAW_MAX_LIMIT =
  parseStrictPositiveInt(process.env.PAGINATION_MAX_LIMIT) ?? 100;
const MAX_LIMIT = Math.max(DEFAULT_LIMIT, RAW_MAX_LIMIT);

export const PAGINATION = Object.freeze({
  DEFAULT_LIMIT,
  MAX_LIMIT,
  DEFAULT_OFFSET: 0,
});

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const STUDENT_ID_REGEX = /^\d{10}$/;
export const RECEIPT_ID_REGEX = /^\d{8}$/;

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

export function assertValidUuid(value, fieldName = 'id') {
  if (!isValidUuid(value)) {
    const err = new Error(`Invalid ${fieldName}: expected a valid UUID`);
    err.status = 400;
    err.code = 'INVALID_UUID';
    throw err;
  }
  return value.trim();
}

export function parsePagination(query = {}) {
  const rawLimit =
    query.limit === undefined || query.limit === null
      ? undefined
      : String(query.limit);
  const rawOffset =
    query.offset === undefined || query.offset === null
      ? undefined
      : String(query.offset);

  const parsedLimit =
    rawLimit !== undefined ? parseStrictPositiveInt(rawLimit) : null;
  const limit =
    parsedLimit !== null
      ? Math.min(parsedLimit, PAGINATION.MAX_LIMIT)
      : PAGINATION.DEFAULT_LIMIT;

  const parsedOffset =
    rawOffset !== undefined ? parseStrictNonNegativeInt(rawOffset) : null;
  const offset = parsedOffset ?? PAGINATION.DEFAULT_OFFSET;

  return { limit, offset };
}
