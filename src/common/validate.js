import { z } from 'zod';
import { badRequest } from './errors.js';

/** Parse `data` with a zod schema or throw VALIDATION_FAILED with field-level issues. */
export function parse(schema, data) {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw badRequest(
      'VALIDATION_FAILED',
      'Some fields are missing or invalid',
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return result.data;
}

/** IDs travel as decimal strings because BigInt does not fit in JSON numbers. */
export const idParam = z
  .union([z.string().regex(/^\d{1,19}$/), z.number().int().positive()])
  .transform((v) => BigInt(v));

/** Null is tried first: a date would otherwise read it as 1 January 1970. */
export const orNull = (schema) => z.union([z.null(), schema]);

/** A page outside Zuneio that members are sent to. */
export const httpsUrl = z.string().trim().max(500).refine((v) => {
  try {
    return new URL(v).protocol === 'https:';
  } catch {
    return false;
  }
}, 'use a full address that starts with https://');

/** Default page size for every paginated list (cursor and skip/limit) when the client sends no limit. */
export const DEFAULT_PAGE_SIZE = 10;

export const cursorQuery = z.object({
  cursor: z.string().regex(/^\d{1,19}$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(DEFAULT_PAGE_SIZE),
});

/** Cursor pagination over a descending BigInt id column. */
export function pageOf(rows, limit, idOf) {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return { items, nextCursor: hasMore ? idOf(items[items.length - 1]).toString() : null };
}

/** Server-side pagination for admin lists: ?skip=0&limit=10 (limit at most 100). */
export const pageQuery = z.object({
  skip: z.coerce.number().int().min(0).max(10_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(DEFAULT_PAGE_SIZE),
});

/** The response fields for a skip/limit window over `total` rows. */
export const pageMeta = (skip, limit, total) => ({ skip, limit, total, page: Math.floor(skip / limit) + 1, totalPages: Math.max(1, Math.ceil(total / limit)) });

/** Slices an in-memory list the same way, for lists built in code rather than read from one table. */
export const pageOfList = (list, { skip, limit }) => ({ rows: list.slice(skip, skip + limit), meta: pageMeta(skip, limit, list.length) });

/**
 * One skip/limit window of `delegate` (a Prisma model) plus the total, counted in the database.
 * Returns { rows, meta }; meta ({ skip, limit, total, page, totalPages }) spreads into the response.
 */
export async function paginate(delegate, { where, orderBy, include, select, skip, limit }) {
  const [total, rows] = await Promise.all([
    delegate.count({ where }),
    delegate.findMany({ where, orderBy, ...(include && { include }), ...(select && { select }), skip, take: limit }),
  ]);
  return { rows, meta: pageMeta(skip, limit, total) };
}
