import { prisma } from '../../common/prisma.js';
import { badRequest, conflict, forbidden } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { creditBalances, grantCredits } from '../billing/billing.service.js';
import { completenessOf } from '../profiles/profile.helpers.js';
import { checkinsAvailable } from '../safety/dateCheckin.service.js';

/**
 * Points for coming by (once a day) and for a profile people can get to know. Points buy Super Likes and
 * Boosts, never anything else, and have no cash value.
 *
 * Nothing here rewards swiping, liking, matching or messaging, however little: paying for those buys spam.
 * There is no leaderboard (it would publish who uses a dating app and how much) and no reminder to come back.
 *
 * tbl_reward_entry is the whole record: a member's points are its sum, and the unique key means each thing
 * counts once: `daily:2026-12-14`, `badge:verified`, `spent:<credit id>`. Points for invited friends
 * (`invite:<friend>`, `invited`) are added by growth/inviteRewards.js.
 */

const DAY = 86_400_000;
/** Points for the 1st to 7th day in a row; then it starts again. */
export const DAILY_POINTS = [5, 5, 10, 10, 15, 15, 30];

/** `days`: earned by coming by that many days in a row; the others by the fact of the same name (factsOf). */
const BADGES = [
  { key: 'profile', points: 50, title: 'The full picture', about: 'Fill in every part of your profile' },
  { key: 'quiz', points: 20, title: 'Knows what matters', about: 'Answer the “How you date” quiz' },
  { key: 'week', points: 20, title: 'One week', about: 'Come by 7 days in a row', days: 7 },
  { key: 'month', points: 100, title: 'One month', about: 'Come by 30 days in a row', days: 30 },
  // No points for these two: nobody should be paid to have their face scanned, or to have us email a friend.
  { key: 'verified', points: 0, title: 'Really you', about: 'Pass the face scan' },
  { key: 'contact', points: 0, title: 'Safety first', about: 'Add a safety contact who says yes', shown: (s) => checkinsAvailable(s) },
];

export const rewardsAvailable = (s) => s['rewards.enabled'] === 1;
const shop = (s) => [
  { item: 'super_like', points: s['rewards.super_like_points'] },
  { item: 'boost', points: s['rewards.boost_points'] },
];

const dayOf = (now, utcOffsetMinutes) => new Date(now.getTime() + utcOffsetMinutes * 60_000).toISOString().slice(0, 10);
const daysBefore = (day, n) => new Date(Date.parse(day) - n * DAY).toISOString().slice(0, 10);

/** Days in a row, from the days collected (newest first). A missed day starts again from nothing. */
export function streakOf(days, today) {
  if (!days.length || days[0] < daysBefore(today, 1)) return 0;
  let n = 1;
  while (n < days.length && days[n] === daysBefore(days[0], n)) n++;
  return n;
}

const lockMember = (tx, userId) => tx.$executeRaw`SELECT 1 FROM tbl_user_master WHERE user_id = ${userId} FOR UPDATE`;
const balanceOf = async (db, userId) => (await db.tbl_reward_entry.aggregate({ where: { user_id: userId }, _sum: { points: true } }))._sum.points ?? 0;

/** What badges are judged on. Streaks are added by stateOf. */
async function factsOf(userId) {
  const [c, quiz, contact] = await Promise.all([
    completenessOf(userId),
    prisma.tbl_user_personality.count({ where: { user_id: userId } }),
    prisma.tbl_trusted_contact.count({ where: { user_id: userId, status: 'confirmed' } }),
  ]);
  return { profile: c.percent === 100, verified: Boolean(c.user.photo_verified_at), quiz: quiz > 0, contact: contact > 0 };
}

/** What the member has, what is waiting for them, and what comes next. */
async function stateOf(db, userId, s, today, facts) {
  const [daily, kept, balance] = await Promise.all([
    db.tbl_reward_entry.findMany({ where: { user_id: userId, entry_key: { startsWith: 'daily:' } }, select: { entry_key: true }, orderBy: { entry_key: 'desc' }, take: 1000 }),
    db.tbl_reward_entry.findMany({ where: { user_id: userId, entry_key: { startsWith: 'badge:' } }, select: { entry_key: true, created_date: true } }),
    balanceOf(db, userId),
  ]);
  const days = daily.map((d) => d.entry_key.slice('daily:'.length));
  // `>=`: someone who flew west is back on a date they have already collected.
  const collectedToday = days.length > 0 && days[0] >= today;
  const streak = streakOf(days, today);
  const withToday = collectedToday ? streak : streak + 1;
  const keptAt = new Map(kept.map((k) => [k.entry_key.slice('badge:'.length), k.created_date]));
  const badges = BADGES.filter((b) => keptAt.has(b.key) || (b.shown?.(s) ?? true)).map(({ key, title, about, points, days: needed }) => ({
    key,
    title,
    about,
    points,
    collectedAt: keptAt.get(key) ?? null,
    waiting: !keptAt.has(key) && (needed ? withToday >= needed : facts[key]),
  }));
  return { balance, streak, collectedToday, dailyPoints: DAILY_POINTS[(withToday - 1) % DAILY_POINTS.length], badges };
}

/** `GET /me/rewards`. `today` is the member's own calendar day. */
export async function rewardsView(userId, utcOffsetMinutes, now = new Date()) {
  const s = await getSettings();
  if (!rewardsAvailable(s)) return { available: false };
  const [state, credits] = await Promise.all([factsOf(userId).then((facts) => stateOf(prisma, userId, s, dayOf(now, utcOffsetMinutes), facts)), creditBalances(userId)]);
  return {
    available: true,
    points: state.balance,
    streak: state.streak,
    collectedToday: state.collectedToday,
    week: DAILY_POINTS,
    canCollect: !state.collectedToday || state.badges.some((b) => b.waiting),
    // What collecting would add now; 0 when only a badge without points is waiting.
    waiting: (state.collectedToday ? 0 : state.dailyPoints) + state.badges.filter((b) => b.waiting).reduce((n, b) => n + b.points, 0),
    badges: state.badges,
    shop: shop(s),
    invitePoints: s['rewards.invite_points'],
    have: { superLike: credits.superLike, boost: credits.boost },
  };
}

/** Collects today's points and every badge that is waiting. Pressing twice adds nothing twice. */
export async function collect(userId, utcOffsetMinutes, now = new Date()) {
  const s = await getSettings();
  if (!rewardsAvailable(s)) throw forbidden('REWARDS_OFF', 'Rewards aren’t available at the moment');
  const today = dayOf(now, utcOffsetMinutes);
  const facts = await factsOf(userId);
  const added = await prisma.$transaction(async (tx) => {
    await lockMember(tx, userId);
    const state = await stateOf(tx, userId, s, today, facts);
    const entries = [
      ...(state.collectedToday ? [] : [{ entry_key: `daily:${today}`, points: state.dailyPoints }]),
      ...state.badges.filter((b) => b.waiting).map((b) => ({ entry_key: `badge:${b.key}`, points: b.points })),
    ];
    if (entries.length) await tx.tbl_reward_entry.createMany({ data: entries.map((e) => ({ user_id: userId, ...e })) });
    return entries.reduce((n, e) => n + e.points, 0);
  });
  return { added, ...(await rewardsView(userId, utcOffsetMinutes, now)) };
}

/**
 * Swaps points for one Super Like or Boost. `seen` is the balance on the member's screen: a repeated request
 * (a double tap, a retry after a lost answer) no longer matches it, so nobody pays twice.
 */
export async function redeem(userId, { item, seen }, now = new Date()) {
  const s = await getSettings();
  if (!rewardsAvailable(s)) throw forbidden('REWARDS_OFF', 'Rewards aren’t available at the moment');
  const { points: price } = shop(s).find((x) => x.item === item);
  await prisma.$transaction(async (tx) => {
    await lockMember(tx, userId);
    const balance = await balanceOf(tx, userId);
    if (balance !== seen) throw conflict('REWARDS_CHANGED', 'Your points have changed. Check them and try again.');
    if (balance < price) throw badRequest('REWARDS_NOT_ENOUGH', `You need ${price - balance} more points for this`);
    const credit = await grantCredits(tx, { userId, type: item, quantity: 1, source: 'rewards', expiresAt: new Date(now.getTime() + s['billing.monthly_credit_valid_days'] * DAY) });
    await tx.tbl_reward_entry.create({ data: { user_id: userId, entry_key: `spent:${credit.credit_id}`, points: -price } });
  });
}
