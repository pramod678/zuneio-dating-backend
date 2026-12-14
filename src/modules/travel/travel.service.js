import { prisma } from '../../common/prisma.js';
import { badRequest, conflict, notFound } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { consume } from '../../common/rateLimit.js';
import { entitlementsFor, requireFeature } from '../billing/billing.service.js';
import { cityForCell, isGated, launchCities, requireAccess } from '../growth/growth.service.js';
import { CITIES, cityByCode } from './cities.js';

/**
 * Travel mode: meet people in another city for a while. For the length of the trip the member's stored cell
 * is the city's centre, so every Discover rule (distance, filters, blocks, boosts) works as it always does,
 * and their own cell waits in tbl_user_travel. Other members see "Visiting <city>" in place of a distance for
 * as long as that is so: nobody is led to believe a visitor lives nearby.
 *
 * A trip ends when the member ends it, when it runs out (on their next visit to Discover, or the sweep), or
 * when they withdraw consent to use their location. City launch places and waitlists stay with the home city.
 * Trips aren't written to the audit log, which is kept for good: where people go is nobody's record to keep.
 */

const DAY = 86_400_000;
export const MAX_DAYS = 30;
const CHANGES_PER_DAY = 10;

/** All location changes for a member wait for each other, so a trip can never swallow a newer home cell. */
const lockMember = (tx, userId) => tx.$executeRaw`SELECT 1 FROM tbl_user_master WHERE user_id = ${userId} FOR UPDATE`;

/** Cities on offer. During a city-by-city launch, only those where Zuneio is open. */
async function citiesOnOffer() {
  if (!(await isGated())) return CITIES;
  const launched = await launchCities();
  const open = await Promise.all(CITIES.map(async (c) => (await cityForCell(c.geohash, launched))?.status === 'open'));
  return CITIES.filter((_, i) => open[i]);
}

/** What the member sees of their trip. Their home area isn't in it. */
export const tripView = (row) => {
  const city = row && cityByCode(row.city_code);
  return row && { city: { code: row.city_code, name: city?.name ?? 'another city', country: city?.country ?? null }, startedAt: row.created_date, endsAt: row.ends_at };
};

/** Ends the member's trip and puts their own area back. With `onlyIfOver`, only once its time is up. */
export async function endTrip(userId, { onlyIfOver = false, now = new Date() } = {}) {
  return prisma.$transaction(async (tx) => {
    await lockMember(tx, userId);
    const row = await tx.tbl_user_travel.findUnique({ where: { user_id: userId } });
    if (!row || (onlyIfOver && row.ends_at > now)) return false;
    // updateMany: the cell is gone if the member withdrew consent, and must not come back.
    await tx.tbl_user_location_cell.updateMany({ where: { user_id: userId }, data: { geohash: row.home_geohash } });
    await tx.tbl_user_travel.delete({ where: { user_id: userId } });
    return true;
  });
}

/** The trip running now, or null. One whose time is up is ended first, so nobody stays away past the end. */
export const currentTrip = (userId, now = new Date()) => ifMigrated(async () => {
  const row = await prisma.tbl_user_travel.findUnique({ where: { user_id: userId } });
  if (!row) return null;
  if (row.ends_at > now) return tripView(row);
  await endTrip(userId, { onlyIfOver: true, now });
  return null;
}, null);

export async function travelView(userId) {
  const [trip, e, cities] = await Promise.all([currentTrip(userId), entitlementsFor(userId), citiesOnOffer()]);
  return { included: e.features.travelMode === true, trip, maxDays: MAX_DAYS, cities: cities.map(({ code, name, country, also }) => ({ code, name, country, also })) };
}

export async function startTrip(userId, { city: code, days }) {
  await requireFeature(userId, 'travelMode');
  await requireAccess(userId);
  const city = (await citiesOnOffer()).find((c) => c.code === code);
  if (!city) throw notFound('TRAVEL_CITY_UNKNOWN', 'Choose a city from the list');
  await consume(`travel:${userId}`, CHANGES_PER_DAY, 86_400, 'TRAVEL_RATE_LIMITED', 'You’ve changed city many times today. Try again tomorrow.');
  const endsAt = new Date(Date.now() + days * DAY);
  const row = await prisma.$transaction(async (tx) => {
    await lockMember(tx, userId);
    const [trip, cell] = await Promise.all([
      tx.tbl_user_travel.findUnique({ where: { user_id: userId } }),
      tx.tbl_user_location_cell.findUnique({ where: { user_id: userId } }),
    ]);
    if (!cell) throw conflict('TRAVEL_NO_LOCATION', 'Share your approximate location first, so we can bring you back home afterwards');
    const home = trip?.home_geohash ?? cell.geohash;
    if (home === city.geohash) throw badRequest('TRAVEL_ALREADY_THERE', `You’re already in ${city.name}`);
    await tx.tbl_user_location_cell.update({ where: { user_id: userId }, data: { geohash: city.geohash } });
    const data = { city_code: city.code, ends_at: endsAt };
    return tx.tbl_user_travel.upsert({ where: { user_id: userId }, create: { user_id: userId, home_geohash: home, ...data }, update: data });
  });
  return tripView(row);
}

/** Saves the cell the member's phone reported. During a trip it becomes the place they return to. */
export async function saveHomeCell(userId, geohash) {
  const write = (db) => db.tbl_user_location_cell.upsert({ where: { user_id: userId }, create: { user_id: userId, geohash }, update: { geohash } });
  const saved = await ifMigrated(
    () => prisma.$transaction(async (tx) => {
      await lockMember(tx, userId);
      const { count } = await tx.tbl_user_travel.updateMany({ where: { user_id: userId }, data: { home_geohash: geohash } });
      if (!count) await write(tx);
      return true;
    }),
    false,
  );
  if (!saved) await write(prisma);
}

/** member id → city name, for those whose stored area is a city they are visiting. */
export async function visitingOf(userIds) {
  if (!userIds.length) return new Map();
  const rows = await ifMigrated(() => prisma.tbl_user_travel.findMany({ where: { user_id: { in: userIds } }, select: { user_id: true, city_code: true } }), []);
  return new Map(rows.map((r) => [r.user_id, cityByCode(r.city_code)?.name ?? 'another city']));
}

/** Whether any plan on offer (or the Free plan) includes travel mode, so the app knows to show it. */
export async function travelOffered() {
  const plans = await prisma.tbl_subscription_plan.findMany({ where: { is_activated: true }, select: { entitlements: true } });
  return plans.some((p) => p.entitlements?.travelMode === true);
}

/** Scheduled: brings back members whose trips are over, even if they haven't opened the app. */
export async function travelSweep(now = new Date()) {
  const over = await prisma.tbl_user_travel.findMany({ where: { ends_at: { lte: now } }, select: { user_id: true }, orderBy: { ends_at: 'asc' }, take: 500 });
  let ended = 0;
  for (const { user_id: userId } of over) if (await endTrip(userId, { onlyIfOver: true, now })) ended++;
  return { ended };
}
