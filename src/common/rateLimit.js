import { redis } from './redis.js';
import { tooMany } from './errors.js';

/**
 * Fixed-window counter in Redis. Throws HTTP 429 with retry-after when exceeded.
 * Starting values live in tbl_app_setting / SRS §7.2 and are tuned later.
 */
export async function consume(key, limit, windowSeconds, code = 'RATE_LIMITED', message = 'Too many requests, try again later') {
  const redisKey = `rl:${key}`;
  const results = await redis.multi().incr(redisKey).expire(redisKey, windowSeconds, 'NX').ttl(redisKey).exec();
  const count = results[0][1];
  const ttl = results[2][1];
  if (count > limit) throw tooMany(code, message, ttl > 0 ? ttl : windowSeconds);
  return { count, remaining: limit - count };
}

/** The current count of a `consume` window without adding to it: { count, ttl } (ttl in seconds, 0 if unused). */
export async function peek(key) {
  const [[, count], [, ttl]] = await redis.multi().get(`rl:${key}`).ttl(`rl:${key}`).exec();
  return { count: Number(count ?? 0), ttl: ttl > 0 ? ttl : 0 };
}

/** Gives one use of a `consume` window back (for an attempt that failed through no fault of the user). */
export async function release(key) {
  const left = await redis.decr(`rl:${key}`);
  if (left < 0) await redis.incr(`rl:${key}`); // nothing was counted: back to 0
}

/** Cooldown: succeeds at most once per window. */
export async function cooldown(key, seconds, code, message) {
  const set = await redis.set(`cd:${key}`, '1', 'EX', seconds, 'NX');
  if (set !== 'OK') {
    const ttl = await redis.ttl(`cd:${key}`);
    throw tooMany(code, message, ttl > 0 ? ttl : seconds);
  }
}
