import { z } from 'zod';
import { prisma } from '../../common/prisma.js';
import { badRequest } from '../../common/errors.js';
import { LOOKUP_TYPE_KEYS, LOOKUP_TYPES } from '../masters/masters.registry.js';

/**
 * Advanced discovery filters (plan feature `advancedFilters`).
 *
 * - verified only: members holding the photo-verified badge;
 * - recently active: active within 1, 3, 7, 14 or 30 days;
 * - lifestyle: per Master-data list (languages, education level, drinking, smoking, exercise), "any of
 *   these values", named by value code exactly like `PUT /me/lookups`. Only members who show their lifestyle details can match, so a filter never reveals
 *   a detail someone hid (FR-PROF-08). Sensitive categories are not lists at all (masters.registry.js).
 *
 * The filters narrow the pool; they never change anyone's ranking score. They are stored even when
 * the plan lapses (and applied again after renewal), and clearing them is always allowed.
 */
export const ACTIVE_WITHIN_DAYS = [1, 3, 7, 14, 30];
const MAX_VALUES_PER_LIST = 10;

export const advancedFiltersBody = z
  .object({
    verifiedOnly: z.boolean().default(false),
    activeWithinDays: z
      .number()
      .int()
      .refine((d) => ACTIVE_WITHIN_DAYS.includes(d), { message: `One of ${ACTIVE_WITHIN_DAYS.join(', ')}` })
      .nullable()
      .default(null),
    lifestyle: z
      .record(z.string(), z.array(z.string().min(1).max(64)).max(MAX_VALUES_PER_LIST))
      .default({}),
  })
  .strict();

export const NO_FILTERS = Object.freeze({ verifiedOnly: false, activeWithinDays: null, lifestyle: {} });

/** True when any filter would narrow the pool. */
export const filtersActive = (f) => Boolean(f.verifiedOnly || f.activeWithinDays || Object.values(f.lifestyle ?? {}).some((ids) => ids.length));

/** API shape from the preference row and its lifestyle rows (each with `lookup: { code }`). */
export function filtersView(pref, rows = []) {
  const lifestyle = {};
  for (const r of rows) (lifestyle[r.lookup_type] ??= []).push(r.lookup.code);
  return { verifiedOnly: pref?.verified_only ?? false, activeWithinDays: pref?.active_within_days ?? null, lifestyle };
}

export async function filtersOf(userId, db = prisma) {
  const [pref, rows] = await Promise.all([
    db.tbl_user_preference.findUnique({ where: { user_id: userId }, select: { verified_only: true, active_within_days: true } }),
    db.tbl_user_preference_lookup.findMany({
      where: { user_id: userId },
      select: { lookup_type: true, lookup: { select: { code: true } } },
      orderBy: { lookup_id: 'asc' },
    }),
  ]);
  return filtersView(pref, rows);
}

/** Replaces the member's advanced filters. Values must be live Master-data entries of the named list. */
export async function setFilters(userId, input) {
  const unknownList = Object.keys(input.lifestyle).find((t) => !LOOKUP_TYPES[t]);
  if (unknownList) throw badRequest('DISC_UNKNOWN_FILTER', `“${unknownList}” isn’t a filter. Use one of: ${LOOKUP_TYPE_KEYS.join(', ')}`);

  const wanted = Object.entries(input.lifestyle).flatMap(([type, codes]) => [...new Set(codes)].map((code) => ({ type, code })));
  const found = wanted.length
    ? await prisma.tbl_lookup_master.findMany({
        where: { OR: wanted.map((w) => ({ lookup_type: w.type, code: w.code })), is_deleted: false, is_activated: true },
        select: { lookup_id: true, lookup_type: true, code: true },
      })
    : [];
  if (found.length !== wanted.length) throw badRequest('DISC_UNKNOWN_FILTER_VALUE', 'One of the chosen values is no longer available. Refresh and try again.');

  await prisma.$transaction([
    prisma.tbl_user_preference.update({
      where: { user_id: userId },
      data: { verified_only: input.verifiedOnly, active_within_days: input.activeWithinDays },
    }),
    prisma.tbl_user_preference_lookup.deleteMany({ where: { user_id: userId } }),
    prisma.tbl_user_preference_lookup.createMany({ data: found.map((l) => ({ user_id: userId, lookup_id: l.lookup_id, lookup_type: l.lookup_type })) }),
  ]);
  return filtersOf(userId);
}

/** Extra `tbl_user_master` conditions for the feed; [] when no filter is set. */
export function filtersWhere(f, now = new Date()) {
  const and = [];
  if (f.verifiedOnly) and.push({ photo_verified_at: { not: null } });
  if (f.activeWithinDays) and.push({ last_active_at: { gte: new Date(now.getTime() - f.activeWithinDays * 86_400_000) } });
  const lists = Object.entries(f.lifestyle ?? {}).filter(([, ids]) => ids.length);
  if (lists.length) {
    // Never match on a detail the candidate hides from everyone.
    and.push({ OR: [{ visibility: { is: null } }, { visibility: { is: { NOT: { hidden_fields: { has: 'lifestyle' } } } } }] });
    for (const [type, codes] of lists) {
      and.push({ lookups: { some: { lookup_type: type, lookup: { code: { in: codes } } } } });
    }
  }
  return and;
}
