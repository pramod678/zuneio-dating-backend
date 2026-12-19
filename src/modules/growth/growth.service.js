import crypto from 'node:crypto';
import ngeohash from 'ngeohash';
import { prisma } from '../../common/prisma.js';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { audit } from '../../common/audit.js';
import { env } from '../../config/env.js';
import { enqueue } from '../../jobs/queue.js';
import { cellDistanceKm } from '../discovery/geo.js';
import { notify } from '../notifications/notifications.service.js';
import { rewardsAvailable } from '../rewards/rewards.service.js';
import { inviteEarnings, NEW_MEMBER_DAYS } from './inviteRewards.js';

/**
 * City-by-city launch (FR-GRO-01) and invite codes (FR-GRO-02).
 *
 * With `growth.city_gating_enabled` = 1, only members in an open city, or with early access from an
 * invite, use Discover and appear in it. Everyone else waits on their city's list and is notified
 * when it opens. Gating is checked when the feed is built, never cached, so switching it on or off
 * takes effect immediately. Members are placed in a city from their ~5 km cell, never a position.
 */

const CITY_PRECISION = 5;
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no 0/O, 1/I

export const isGated = async () => (await getSettings())['growth.city_gating_enabled'] === 1;

export const cityCenterGeohash = (latitude, longitude) => ngeohash.encode(latitude, longitude, CITY_PRECISION);

export function cityCenter(c) {
  const { latitude, longitude } = ngeohash.decode(c.center_geohash);
  return { latitude: Math.round(latitude * 1000) / 1000, longitude: Math.round(longitude * 1000) / 1000 };
}

export const launchCities = () => prisma.tbl_city_master.findMany({ where: { is_deleted: false } });

/** Nearest city whose radius covers the cell, or null. Pass `cities` (launchCities) to place many cells. */
export async function cityForCell(cell, cities) {
  cities ??= await launchCities();
  let best = null;
  for (const c of cities) {
    const km = cellDistanceKm(cell, c.center_geohash);
    if (km <= c.radius_km && (!best || km < best.km)) best = { c, km };
  }
  return best?.c ?? null;
}

/** Called after every location update. Moving to another city starts a new place in its list. */
export async function assignCity(userId, cell) {
  const city = await cityForCell(cell);
  const entry = await prisma.tbl_city_waitlist.findUnique({ where: { user_id: userId } });
  if (!city) {
    if (entry) await prisma.tbl_city_waitlist.delete({ where: { user_id: userId } });
    return null;
  }
  if (!entry) await prisma.tbl_city_waitlist.create({ data: { user_id: userId, city_id: city.city_id } });
  else if (entry.city_id !== city.city_id) {
    await prisma.tbl_city_waitlist.update({ where: { user_id: userId }, data: { city_id: city.city_id, joined_at: new Date(), notified_at: null } });
  }
  return city;
}

/** Prisma filter: candidates allowed into Discover while gating is on. */
export const accessWhere = () => ({
  OR: [{ waitlist_entry: { is: { city: { is: { status: 'open', is_deleted: false } } } } }, { invite_redemption: { isNot: null } }],
});

/** Whether the member may use Discover, and why not. */
export async function accessFor(userId) {
  if (!(await isGated())) return { gated: false, allowed: true, reason: null };
  const [entry, redemption] = await Promise.all([
    prisma.tbl_city_waitlist.findUnique({ where: { user_id: userId }, include: { city: true } }),
    prisma.tbl_invite_redemption.findUnique({ where: { user_id: userId } }),
  ]);
  const earlyAccess = Boolean(redemption);
  const open = entry?.city && !entry.city.is_deleted && entry.city.status === 'open';
  return {
    gated: true,
    allowed: Boolean(open || earlyAccess),
    reason: open || earlyAccess ? null : entry ? 'waitlisted' : 'not_covered',
    entry,
    earlyAccess,
  };
}

/** Position and progress for the member's city list. */
export async function waitlistView(userId, access) {
  const a = access ?? (await accessFor(userId));
  const entry = a.entry ?? (await prisma.tbl_city_waitlist.findUnique({ where: { user_id: userId }, include: { city: true } }));
  if (!entry) return { city: null, position: null, waiting: null, threshold: null };
  const [ahead, waiting] = await Promise.all([
    prisma.tbl_city_waitlist.count({ where: { city_id: entry.city_id, joined_at: { lt: entry.joined_at } } }),
    prisma.tbl_city_waitlist.count({ where: { city_id: entry.city_id } }),
  ]);
  return {
    city: { cityId: entry.city.city_id.toString(), name: entry.city.name, status: entry.city.status },
    position: entry.city.status === 'open' ? null : ahead + 1,
    waiting,
    threshold: entry.city.launch_threshold,
  };
}

export async function growthStatus(userId) {
  const access = await accessFor(userId);
  return { gated: access.gated, allowed: access.allowed, reason: access.reason, earlyAccess: access.earlyAccess ?? false, ...(await waitlistView(userId, access)) };
}

// ─────────────────────────────────────────────── Invite codes

export function newCode(length = 8) {
  const bytes = crypto.randomBytes(length);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

export const normalizeCode = (raw) => String(raw).toUpperCase().replace(/[^A-Z0-9]/g, '');

/** ABCD-2345: in groups of four, so it is easy to read out. */
export const spacedCode = (code) => (code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code);

/** INVITE_LINK_BASE, or this server's own page (invitePage.routes.js). */
const inviteLink = (code) => `${(env.INVITE_LINK_BASE || `${env.PUBLIC_BASE_URL.replace(/\/$/, '')}/i`).replace(/\/$/, '')}/${code}`;

/** Uses matter only for early access: with city gating off, anyone can join, so a member's code never runs out. */
const usedUp = (row, gated) => (row.kind === 'cohort' || gated) && row.used_count >= row.max_uses;

/** The member's personal invite code, created the first time they ask for it, and what sharing it brings. */
export async function memberInvite(user) {
  const userId = user.user_id;
  const s = await getSettings();
  let row = await prisma.tbl_invite_code.findFirst({ where: { owner_user_id: userId, kind: 'member' } });
  if (!row) {
    for (let attempt = 0; !row && attempt < 5; attempt++) {
      try {
        row = await prisma.tbl_invite_code.create({ data: { code: newCode(), kind: 'member', owner_user_id: userId, max_uses: s['growth.member_invites'] } });
      } catch (err) {
        if (err.code !== 'P2002') throw err;
      }
    }
  }
  const [{ gated, allowed }, redeemed, earn] = await Promise.all([accessFor(userId), prisma.tbl_invite_redemption.count({ where: { user_id: userId } }), inviteEarnings(userId, s)]);
  return {
    code: row.code,
    link: inviteLink(row.code),
    // Apps from before unlimited codes read only `usesLeft`, and stop sharing at 0.
    usesLeft: gated ? Math.max(0, row.max_uses - row.used_count) : Math.max(1, row.max_uses),
    unlimited: !gated,
    used: row.used_count,
    active: row.is_activated,
    earn,
    // Whether entering someone else's code still does anything for this member.
    canEnter: !redeemed && (!allowed || user.created_date > new Date(Date.now() - NEW_MEMBER_DAYS * 86_400_000)),
  };
}

/** Redeem once per member. Every failure gives the same answer, so codes can't be probed. */
export async function redeemInvite(user, rawCode, req) {
  await consume(`growth:redeem:${user.user_id}`, 10, 3600, 'GROWTH_RATE_LIMITED', 'Too many tries. Try again later.');
  if (await prisma.tbl_invite_redemption.findUnique({ where: { user_id: user.user_id } })) {
    throw conflict('GROWTH_INVITE_ALREADY_REDEEMED', 'You’ve already used an invite');
  }
  const invalid = () => badRequest('GROWTH_INVITE_INVALID', 'This invite code isn’t valid or has been used up');
  const code = normalizeCode(rawCode);
  const row = await prisma.tbl_invite_code.findUnique({ where: { code } });
  const now = new Date();
  const gated = await isGated();
  if (!row || !row.is_activated || row.owner_user_id === user.user_id || (row.expires_at && row.expires_at <= now) || usedUp(row, gated)) throw invalid();
  if (row.city_id) {
    const entry = await prisma.tbl_city_waitlist.findUnique({ where: { user_id: user.user_id } });
    if (entry && entry.city_id !== row.city_id) throw badRequest('GROWTH_INVITE_WRONG_CITY', 'This invite is for another city');
  }
  await prisma.$transaction(async (tx) => {
    // Counted atomically so two people can't both take a code's last use.
    const taken = await tx.tbl_invite_code.updateMany({ where: { code_id: row.code_id, ...(row.kind === 'cohort' || gated ? { used_count: { lt: row.max_uses } } : {}) }, data: { used_count: { increment: 1 } } });
    if (!taken.count) throw invalid();
    await tx.tbl_invite_redemption.create({ data: { user_id: user.user_id, code_id: row.code_id } });
    await audit({ actorType: 'user', actorId: user.user_id, action: 'growth.invite_redeemed', objectType: 'invite_code', objectId: row.code_id, metadata: { kind: row.kind }, req }, tx);
  });
  if (row.owner_user_id) {
    const s = await getSettings();
    const next = rewardsAvailable(s) && s['rewards.invite_points'] ? `You get ${s['rewards.invite_points']} points once they’ve settled in.` : 'Thank you!';
    await notify(row.owner_user_id, { category: 'account', title: 'Your invite was used', body: `Someone joined Zuneio with your invite. ${next}`, deepLink: 'zuneio://invite' });
  }
  return growthStatus(user.user_id);
}

export async function createCohortCode(admin, { code, label, maxUses, expiresAt, cityId }, req) {
  const value = code ? normalizeCode(code) : newCode();
  if (value.length < 4 || value.length > 20) throw badRequest('GROWTH_INVALID_CODE', 'Use 4–20 letters and digits');
  if (cityId && !(await prisma.tbl_city_master.findFirst({ where: { city_id: cityId, is_deleted: false } }))) throw notFound('GROWTH_CITY_NOT_FOUND', 'No such city');
  const row = await prisma.tbl_invite_code.create({
    data: { code: value, kind: 'cohort', label, max_uses: maxUses, expires_at: expiresAt ?? null, city_id: cityId ?? null, created_by: admin.admin_id },
  });
  await audit({ actorType: 'admin', actorId: admin.admin_id, action: 'growth.code_created', objectType: 'invite_code', objectId: row.code_id, metadata: { label, maxUses }, req });
  return row;
}

// ─────────────────────────────────────────────── Opening a city

export async function openCity(cityId, actor, req) {
  const opened = await prisma.tbl_city_master.updateMany({ where: { city_id: cityId, status: 'waitlist', is_deleted: false }, data: { status: 'open', opened_at: new Date() } });
  if (!opened.count) throw conflict('GROWTH_CITY_NOT_WAITING', 'This city is already open');
  await audit({
    actorType: actor ? 'admin' : 'system',
    actorId: actor?.admin_id,
    action: 'growth.city_opened',
    objectType: 'city',
    objectId: cityId,
    metadata: { automatic: !actor },
    req,
  });
  await enqueue('growth.city_opened', { cityId: cityId.toString() });
}

/** Job: tells everyone waiting in the city, in batches. Idempotent through notified_at. */
export async function notifyCityOpened(cityId) {
  const city = await prisma.tbl_city_master.findUnique({ where: { city_id: cityId } });
  if (!city || city.status !== 'open') return 0;
  let sent = 0;
  for (;;) {
    const batch = await prisma.tbl_city_waitlist.findMany({ where: { city_id: cityId, notified_at: null }, take: 200, orderBy: { joined_at: 'asc' } });
    if (!batch.length) return sent;
    for (const w of batch) {
      await notify(w.user_id, { category: 'account', title: `Zuneio is open in ${city.name}`, body: 'You can start meeting people near you now.', deepLink: 'zuneio://discover' });
    }
    await prisma.tbl_city_waitlist.updateMany({ where: { user_id: { in: batch.map((w) => w.user_id) } }, data: { notified_at: new Date() } });
    sent += batch.length;
  }
}

/** Scheduled: opens cities set to open automatically once enough members are waiting. */
export async function growthSweep() {
  const cities = await prisma.tbl_city_master.findMany({ where: { status: 'waitlist', auto_open: true, is_deleted: false }, include: { _count: { select: { waitlist: true } } } });
  let opened = 0;
  for (const c of cities) {
    if (c._count.waitlist >= c.launch_threshold) {
      await openCity(c.city_id, null).catch((err) => {
        if (err.code !== 'GROWTH_CITY_NOT_WAITING') throw err;
      });
      opened++;
    }
  }
  return opened;
}

export async function requireAccess(userId) {
  const a = await accessFor(userId);
  if (!a.allowed) throw forbidden('GROWTH_WAITLISTED', 'Zuneio isn’t open in your area yet. You’re on the waitlist.');
}
