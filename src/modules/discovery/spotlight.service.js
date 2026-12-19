import { prisma } from '../../common/prisma.js';
import { redis } from '../../common/redis.js';
import { logger } from '../../common/logger.js';
import { audit } from '../../common/audit.js';
import { badRequest, conflict, forbidden } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { restrictionOf } from '../../middleware/auth.js';
import { consumeCredit, creditBalances } from '../billing/billing.service.js';
import { accessFor } from '../growth/growth.service.js';
import { publicProfile, PUBLIC_PROFILE_INCLUDE } from '../profiles/profile.serializer.js';
import { profileExtras } from '../profiles/profileExtras.js';
import { currentTrip } from '../travel/travel.service.js';
import { candidateWhere, excludedFor, loadViewer, scanRequired } from './discovery.service.js';
import { cellDistanceKm, distanceBand } from './geo.js';

/**
 * Spotlight: a labelled row at the top of Discover that members pay to be in for a while. It follows the same
 * rules as the feed (preferences both ways, blocks, distance), so it never shows anyone Discover wouldn't, and
 * it says what it is: nobody is passed off as a recommendation.
 */
const HOUR = 3_600_000;
/** Profiles looked at before the distance check; the row itself holds `spotlight.slots`. */
const POOL = 200;

const seenKey = (id) => `spotlight:seen:${id}`;

const running = (userId, now) => ifMigrated(() => prisma.tbl_profile_spotlight.findFirst({ where: { user_id: userId, ends_at: { gt: now } }, orderBy: { ends_at: 'desc' } }), null);

/** How many different members it was shown to, approximately: Redis counts them without keeping who they were. */
async function viewOf(row) {
  if (!row) return null;
  const seenBy = await redis.pfcount(seenKey(row.spotlight_id)).catch(() => 0);
  return { startedAt: row.started_at, endsAt: row.ends_at, seenBy };
}

/** The member's own: what they have, and whether one is running. */
export async function mySpotlight(userId, now = new Date()) {
  const s = await getSettings();
  const [credits, row] = await Promise.all([creditBalances(userId, now), running(userId, now)]);
  return { available: s['spotlight.enabled'] === 1, credits: credits.spotlight, hours: s['spotlight.hours'], active: await viewOf(row) };
}

export async function startSpotlight(user, req) {
  const userId = user.user_id;
  const now = new Date();
  const s = await getSettings();
  if (s['spotlight.enabled'] !== 1) throw forbidden('SPOTLIGHT_OFF', 'Spotlight isn’t available at the moment');
  // Nobody would see it, so don't take anything for it.
  const [profile, cell, incognito] = await Promise.all([
    prisma.tbl_user_profile.findUnique({ where: { user_id: userId }, select: { discovery_paused: true } }),
    prisma.tbl_user_location_cell.count({ where: { user_id: userId } }),
    prisma.tbl_user_visibility_setting.count({ where: { user_id: userId, incognito_until: { gt: now } } }),
  ]);
  if (!user.discovery_eligible || profile?.discovery_paused || !cell || incognito || restrictionOf(user, now) || (scanRequired(s) && !user.photo_verified_at)) {
    throw conflict('SPOTLIGHT_HIDDEN', 'Your profile isn’t showing in Discover right now, so nobody would see it. Nothing was used.');
  }
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_039}::int, ${Number(userId % 2147483647n)}::int)`;
    if (await tx.tbl_profile_spotlight.count({ where: { user_id: userId, ends_at: { gt: now } } })) throw conflict('SPOTLIGHT_ACTIVE', 'You’re already in the Spotlight');
    const credit = await consumeCredit(tx, userId, 'spotlight', now);
    if (!credit) throw badRequest('BILLING_NO_CREDITS', 'You don’t have a Spotlight left');
    const row = await tx.tbl_profile_spotlight.create({ data: { user_id: userId, credit_id: credit.credit_id, started_at: now, ends_at: new Date(now.getTime() + s['spotlight.hours'] * HOUR) } });
    await audit({ actorType: 'user', actorId: userId, action: 'billing.spotlight_started', objectType: 'spotlight', objectId: row.spotlight_id, req }, tx);
  });
  return mySpotlight(userId, now);
}

/** Anyone's equal chance at each opening: no bidding, and no order to be at the top of. */
function shuffled(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The row in Discover. Empty whenever the feed itself would be closed to this member. */
export async function spotlightRow(userId) {
  const s = await getSettings();
  if (s['spotlight.enabled'] !== 1) return { items: [] };
  await consume(`disc:spotlight:${userId}`, s['discovery.profile_fetch_per_hour'], 3600, 'DISC_RATE_LIMITED', 'Take a short break and try again soon');
  const trip = await currentTrip(userId);
  const viewer = await loadViewer(userId);
  if (!viewer.profile || !viewer.preference || viewer.profile.discovery_paused || !viewer.location_cell || !viewer.discovery_eligible) return { items: [] };
  if (scanRequired(s) && !viewer.photo_verified_at) return { items: [] };
  const access = await accessFor(userId);
  if (!access.allowed) return { items: [] };

  const now = new Date();
  const live = await ifMigrated(() => prisma.tbl_profile_spotlight.findMany({ where: { ends_at: { gt: now } }, select: { spotlight_id: true, user_id: true }, orderBy: { ends_at: 'asc' } }), []);
  if (!live.length) return { items: [] };
  const exclude = await excludedFor(userId, s, now);
  const eligible = live.filter((r) => !exclude.has(r.user_id)).map((r) => r.user_id);
  if (!eligible.length) return { items: [] };
  const near = (
    await prisma.tbl_user_master.findMany({
      where: { ...candidateWhere(viewer, now, { gated: access.gated, scanRequired: scanRequired(s) }), user_id: { in: shuffled(eligible).slice(0, POOL * 5) } },
      select: { user_id: true, location_cell: true, preference: { select: { distance_km: true } } },
      take: POOL,
    })
  )
    .map((c) => ({ id: c.user_id, km: cellDistanceKm(viewer.location_cell.geohash, c.location_cell.geohash), max: Math.min(viewer.preference.distance_km, c.preference.distance_km) }))
    .filter((c) => c.km <= c.max);
  const chosen = shuffled(near).slice(0, s['spotlight.slots']);
  if (!chosen.length) return { items: [] };

  const ids = chosen.map((c) => c.id);
  const users = await prisma.tbl_user_master.findMany({ where: { user_id: { in: ids } }, include: PUBLIC_PROFILE_INCLUDE });
  const byId = new Map(users.map((u) => [u.user_id, u]));
  const extrasOf = await profileExtras(userId, users, now);
  const mine = new Set(viewer.interests.map((i) => i.interest_id));

  const spotOf = new Map(live.map((r) => [r.user_id, r.spotlight_id]));
  const pipeline = redis.pipeline();
  // Kept a day longer than the longest one runs.
  for (const id of ids) pipeline.pfadd(seenKey(spotOf.get(id)), String(userId)).expire(seenKey(spotOf.get(id)), 8 * 86_400);
  await pipeline.exec().catch((err) => logger.warn({ err }, 'spotlight views were not counted'));

  return {
    items: chosen
      .filter((c) => byId.has(c.id))
      .map((c) => publicProfile(byId.get(c.id), { viewerInterestIds: mine, distanceBand: trip ? null : distanceBand(c.km), ...extrasOf(c.id) })),
  };
}
