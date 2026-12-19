import { prisma } from '../../common/prisma.js';
import { redis } from '../../common/redis.js';
import { logger } from '../../common/logger.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { restrictionOf } from '../../middleware/auth.js';
import { notify } from '../notifications/notifications.service.js';
import { activeBoost, creditBalances, requireFeature, startBoost } from './billing.service.js';

/**
 * Boosts that start later. Scheduling takes nothing: the credit is used in the same transaction that starts the
 * Boost, so one that can't start costs nothing and the member is told why.
 */
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
export const MIN_MINUTES = 5;
export const MAX_DAYS = 14;
export const MAX_WAITING = 5;
/** Later than this and it is skipped: they chose a time when they expected people to be around. */
export const LATE_MINUTES = 60;
const KEEP_DAYS = 30;

const view = (r) => ({ scheduleId: r.schedule_id.toString(), startAt: r.start_at, status: r.status === 'starting' ? 'waiting' : r.status, reason: r.skip_reason });

// ─────────────────────────────────────────────── When to start

/** Below this, the busiest hour would say more about a few people than about the area. */
const ENOUGH = { likes: 200, membersPerHour: 20 };
const GENERAL_HOURS = [20, 21];

/** The hours of the day (in the member's time) when most people near them are liking profiles, or null. */
async function busyHours(userId, offset, now) {
  const cell = await prisma.tbl_user_location_cell.findUnique({ where: { user_id: userId }, select: { geohash: true } });
  if (!cell) return null;
  // Three characters is an area of about 150 km.
  const area = cell.geohash.slice(0, 3);
  const key = `boost:busy:${area}:${offset}`;
  const cached = await redis.get(key);
  if (cached) return JSON.parse(cached);
  const since = new Date(now.getTime() - 28 * DAY);
  const rows = await prisma.$queryRaw`
    SELECT EXTRACT(HOUR FROM l.created_date + make_interval(mins => ${offset}::int))::int AS hour,
           count(*)::int AS likes, count(DISTINCT l.actor_user_id)::int AS members
    FROM tbl_user_like l JOIN tbl_user_location_cell c ON c.user_id = l.actor_user_id
    WHERE l.created_date >= ${since} AND c.geohash LIKE ${`${area}%`}
    GROUP BY 1`;
  const total = rows.reduce((a, r) => a + r.likes, 0);
  const best = rows.filter((r) => r.members >= ENOUGH.membersPerHour).sort((a, b) => b.likes - a.likes).slice(0, 2);
  const hours = total >= ENOUGH.likes && best.length ? best.map((r) => r.hour) : null;
  await redis.set(key, JSON.stringify(hours), 'EX', 6 * 3600);
  return hours;
}

/** The next time each of these hours comes round, at least half an hour away. */
function nextTimes(hours, offset, now) {
  const local = new Date(now.getTime() + offset * MINUTE);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - offset * MINUTE;
  const times = [];
  for (let day = 0; day < 3; day++) for (const h of hours) times.push(midnight + day * DAY + h * HOUR);
  return times.filter((t) => t >= now.getTime() + 30 * MINUTE).sort((a, b) => a - b).slice(0, 3).map((t) => new Date(t));
}

// ─────────────────────────────────────────────── The member's schedule

export async function boostSchedule(userId, utcOffsetMinutes = 330, now = new Date()) {
  const s = await getSettings();
  const [rows, credits, hours] = await Promise.all([
    prisma.tbl_boost_schedule.findMany({
      where: { user_id: userId, OR: [{ status: { in: ['waiting', 'starting'] } }, { status: 'skipped', start_at: { gte: new Date(now.getTime() - 3 * DAY) } }] },
      orderBy: { start_at: 'asc' },
    }),
    creditBalances(userId, now),
    busyHours(userId, utcOffsetMinutes, now).catch((err) => {
      logger.warn({ err }, 'busy hours could not be worked out');
      return null;
    }),
  ]);
  return {
    items: rows.map(view),
    boosts: credits.boost,
    minutes: s['billing.boost_minutes'],
    maxWaiting: MAX_WAITING,
    minMinutes: MIN_MINUTES,
    maxDays: MAX_DAYS,
    // `nearby`: from when people around them are active. `general`: not enough activity yet to say.
    suggestions: { basis: hours ? 'nearby' : 'general', times: nextTimes(hours ?? GENERAL_HOURS, utcOffsetMinutes, now) },
  };
}

export async function scheduleBoost(user, startAt, now = new Date()) {
  const userId = user.user_id;
  const s = await getSettings();
  if (s['billing.boost_schedule_enabled'] !== 1) throw forbidden('BOOST_SCHEDULE_OFF', 'Scheduling a Boost isn’t available at the moment');
  await requireFeature(userId, 'boostSchedule', 'Scheduling a Boost is included with our paid plans. Upgrade to use it.');
  if (startAt.getTime() < now.getTime() + (MIN_MINUTES - 1) * MINUTE) throw badRequest('SCHEDULE_TOO_SOON', `Choose a time at least ${MIN_MINUTES} minutes from now`);
  if (startAt.getTime() > now.getTime() + MAX_DAYS * DAY + MINUTE) throw badRequest('SCHEDULE_TOO_FAR', `Choose a time within the next ${MAX_DAYS} days`);
  const gap = s['billing.boost_minutes'] * MINUTE;

  const row = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_017}::int, ${Number(userId % 2147483647n)}::int)`;
    const waiting = await tx.tbl_boost_schedule.findMany({ where: { user_id: userId, status: { in: ['waiting', 'starting'] } } });
    if (waiting.length >= MAX_WAITING) throw conflict('SCHEDULE_FULL', `You can schedule up to ${MAX_WAITING} Boosts`);
    if (waiting.some((w) => Math.abs(w.start_at - startAt) < gap)) throw conflict('SCHEDULE_OVERLAPS', 'You already have a Boost at about that time');
    // Promise only what they have: one Boost left is one Boost scheduled.
    if ((await creditBalances(userId, now, tx)).boost <= waiting.length) throw badRequest('BILLING_NO_CREDITS', waiting.length ? 'All the Boosts you have are already scheduled' : 'You don’t have any boosts left');
    // A skipped one at this exact time makes way.
    await tx.tbl_boost_schedule.deleteMany({ where: { user_id: userId, start_at: startAt, status: { in: ['skipped', 'started'] } } });
    return tx.tbl_boost_schedule.create({ data: { user_id: userId, start_at: startAt } });
  });
  return view(row);
}

/** Cancels a waiting Boost, or clears a skipped one from the list. */
export async function cancelBoost(userId, scheduleId) {
  const mine = { schedule_id: scheduleId, user_id: userId };
  if (!(await prisma.tbl_boost_schedule.count({ where: mine }))) throw notFound();
  const { count } = await prisma.tbl_boost_schedule.deleteMany({ where: { ...mine, status: { in: ['waiting', 'skipped'] } } });
  if (!count) throw conflict('SCHEDULE_STARTED', 'This Boost has already started');
  return { cancelled: true };
}

// ─────────────────────────────────────────────── Starting them

const WHY = {
  no_credits: 'You didn’t have a Boost left when it was due.',
  hidden: 'Your profile wasn’t showing in Discover at the time. Nothing was used.',
  busy: 'Another Boost was still running. Nothing was used.',
  late: 'We couldn’t start it on time. Nothing was used.',
};

async function skip(row, reason) {
  await prisma.tbl_boost_schedule.update({ where: { schedule_id: row.schedule_id }, data: { status: 'skipped', skip_reason: reason } });
  await notify(row.user_id, { category: 'account', title: 'Your scheduled Boost didn’t start', body: WHY[reason], deepLink: 'zuneio://premium' });
  return 'skipped';
}

async function startOne(row, now) {
  const user = await prisma.tbl_user_master.findUnique({ where: { user_id: row.user_id } });
  if (now.getTime() - row.start_at.getTime() > LATE_MINUTES * MINUTE) return skip(row, (await activeBoost(row.user_id, now)) ? 'busy' : 'late');
  // Nobody would see it, so don't spend it.
  const incognito = await prisma.tbl_user_visibility_setting.count({ where: { user_id: row.user_id, incognito_until: { gt: now } } });
  if (user.account_status !== 'active' || !user.discovery_eligible || incognito || restrictionOf(user, now)) return skip(row, 'hidden');
  try {
    await startBoost(user, undefined, (tx, boost) => tx.tbl_boost_schedule.update({ where: { schedule_id: row.schedule_id }, data: { status: 'started', boost_id: boost.boost_id } }));
  } catch (err) {
    if (err instanceof AppError && err.code === 'BILLING_NO_CREDITS') return skip(row, 'no_credits');
    // One they started themselves is still running, or a fault of ours: try again until it is too late.
    if (!(err instanceof AppError)) logger.error({ err, scheduleId: row.schedule_id.toString() }, 'scheduled boost failed, will try again');
    await prisma.tbl_boost_schedule.updateMany({ where: { schedule_id: row.schedule_id, status: 'starting' }, data: { status: 'waiting', claimed_at: null } });
    return 'retry';
  }
  await notify(row.user_id, { category: 'account', title: 'Your Boost has started', body: 'More people near you are seeing your profile now.', deepLink: 'zuneio://discover' });
  return 'started';
}

/** Every minute: starts what is due. Safe from several processes, because each row is claimed first. */
export async function boostScheduleSweep(now = new Date()) {
  const result = { started: 0, skipped: 0, retry: 0 };
  if ((await getSettings())['billing.boost_schedule_enabled'] !== 1) return result;
  // Starting is all or nothing, so a claim left behind by a process that stopped can simply be taken back.
  await prisma.tbl_boost_schedule.updateMany({ where: { status: 'starting', claimed_at: { lt: new Date(now.getTime() - 5 * MINUTE) } }, data: { status: 'waiting', claimed_at: null } });
  const due = await prisma.tbl_boost_schedule.findMany({ where: { status: 'waiting', start_at: { lte: now } }, orderBy: { start_at: 'asc' }, take: 200 });
  for (const row of due) {
    const claimed = await prisma.tbl_boost_schedule.updateMany({ where: { schedule_id: row.schedule_id, status: 'waiting' }, data: { status: 'starting', claimed_at: now } });
    if (claimed.count) result[await startOne(row, now)]++;
  }
  await prisma.tbl_boost_schedule.deleteMany({ where: { status: { in: ['started', 'skipped'] }, start_at: { lt: new Date(now.getTime() - KEEP_DAYS * DAY) } } });
  return result;
}
