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

/** Cooldown: succeeds at most once per window. */
export async function cooldown(key, seconds, code, message) {
  const set = await redis.set(`cd:${key}`, '1', 'EX', seconds, 'NX');
  if (set !== 'OK') {
    const ttl = await redis.ttl(`cd:${key}`);
    throw tooMany(code, message, ttl > 0 ? ttl : seconds);
  }
}
