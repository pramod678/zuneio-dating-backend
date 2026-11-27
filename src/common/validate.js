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

export const cursorQuery = z.object({
  cursor: z.string().regex(/^\d{1,19}$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** Cursor pagination over a descending BigInt id column. */
export function pageOf(rows, limit, idOf) {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return { items, nextCursor: hasMore ? idOf(items[items.length - 1]).toString() : null };
}
