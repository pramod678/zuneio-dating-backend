import { redis } from './redis.js';

/** How often something was used each day, for staff totals where there is no row to count. Not by whom. */
const DAY = 86_400_000;
const KEEP_SECONDS = 40 * 86_400;
const keyOf = (what, at) => `count:${what}:${new Date(at).toISOString().slice(0, 10)}`;

export const countToday = (what, now = Date.now()) => redis.multi().incr(keyOf(what, now)).expire(keyOf(what, now), KEEP_SECONDS).exec();

export async function countedSince(what, since, now = Date.now()) {
  const days = [];
  for (let t = now; t > since.getTime(); t -= DAY) days.push(keyOf(what, t));
  return days.length ? (await redis.mget(days)).reduce((sum, v) => sum + Number(v ?? 0), 0) : 0;
}
