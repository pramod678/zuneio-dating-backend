import { redis } from '../../common/redis.js';

/**
 * "Active now" in chats. The app sends a heartbeat about once a minute while it is open in the
 * foreground and clears it when it goes to the background, so a member shows as active for at most
 * PRESENCE_TTL_SECONDS after they last had the app open. Nothing is stored in the database.
 *
 * Reciprocal like read receipts: when either member turns "Active status" off, neither sees the other's.
 */
export const PRESENCE_TTL_SECONDS = 90;

const key = (userId) => `presence:${userId}`;

export async function setPresence(userId, active) {
  if (active) await redis.set(key(userId), '1', 'EX', PRESENCE_TTL_SECONDS);
  else await redis.del(key(userId));
  return { active };
}

/** The subset of `userIds` (BigInt) active right now, as a Set of strings. */
export async function activeNow(userIds) {
  if (!userIds.length) return new Set();
  const values = await redis.mget(userIds.map(key));
  return new Set(userIds.filter((_, i) => values[i]).map((id) => id.toString()));
}

/** Both members allow "Active now" to be shown. */
export const activeStatusOn = (a, b) => (a.preference?.show_active_status ?? true) && (b.preference?.show_active_status ?? true);
