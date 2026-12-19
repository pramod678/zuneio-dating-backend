import { prisma } from '../../common/prisma.js';
import { redis } from '../../common/redis.js';
import { metrics } from '../../common/metrics.js';
import { getSettings } from '../../common/settings.js';
import { pushProvider } from '../../providers/index.js';
import { enqueue } from '../../jobs/queue.js';

/** Categories members can switch off (FR-NOTIF-02). Safety and account notices always go out. */
const CATEGORY_SETTING = { match: 'matches', message: 'messages', like: 'likes' };

export const PREFERENCE_DEFAULTS = {
  matches: true,
  messages: true,
  likes: true,
  quiet_hours_enabled: false,
  quiet_start_minute: 22 * 60,
  quiet_end_minute: 7 * 60,
  timezone: 'Asia/Kolkata',
};

export async function notificationPreferences(userId, db = prisma) {
  return (await db.tbl_notification_preference.findUnique({ where: { user_id: BigInt(userId) } })) ?? { ...PREFERENCE_DEFAULTS };
}

export function isValidTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Minutes after local midnight in the member's time zone. */
function localMinute(now, timezone) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return get('hour') * 60 + get('minute');
}

/** Quiet hours may wrap midnight (22:00–07:00). */
export function inQuietHours(pref, now = new Date()) {
  if (!pref.quiet_hours_enabled) return false;
  const start = pref.quiet_start_minute;
  const end = pref.quiet_end_minute;
  if (start === end) return false;
  const m = localMinute(now, pref.timezone);
  return start < end ? m >= start && m < end : m >= start || m < end;
}

async function createNotice(db, data, replaceUnread) {
  if (replaceUnread) await db.tbl_notification.deleteMany({ where: { user_id: data.user_id, category: data.category, deep_link: data.deep_link, read_at: null } });
  return db.tbl_notification.create({ data });
}

/**
 * Creates an in-app notification and queues push delivery. Titles and bodies must stay
 * generic: lock screens never show message content (FR-NOTIF-03). With `replaceUnread`, an
 * unread notice for the same screen is replaced instead of stacking (FR-NOTIF-06 de-duplication).
 */
export async function notify(userId, { category, title, body, deepLink, replaceUnread = false }, tx = prisma) {
  const data = { user_id: BigInt(userId), category, title, body, deep_link: deepLink ?? null };
  const n =
    replaceUnread && tx === prisma
      ? await prisma.$transaction((t) => createNotice(t, data, true))
      : await createNotice(tx, data, replaceUnread);
  // Push is queued after the caller's transaction; a failed push never rolls back state.
  setImmediate(() => enqueue('notification.push', { notificationId: n.notification_id.toString() }).catch(() => {}));
  return n;
}

/** Why a push is held back, or null to send it. The in-app notice is kept either way. */
async function suppressionReason(n, pref, s) {
  // Promotions never wake anyone: held during quiet hours (still in the app's list).
  if (n.category === 'promotion' && inQuietHours(pref)) return 'quiet_hours';
  // News from clubs and events can wait until morning too.
  if (n.category === 'community' && inQuietHours(pref)) return 'quiet_hours';
  const setting = CATEGORY_SETTING[n.category];
  if (!setting) return null;
  if (!pref[setting]) return 'muted';
  if (inQuietHours(pref)) return 'quiet_hours';
  if (n.category === 'message') {
    const key = `notif:cd:${n.user_id}:${n.deep_link}`;
    const fresh = await redis.set(key, '1', 'EX', s['notifications.message_push_cooldown_seconds'], 'NX');
    if (fresh !== 'OK') return 'deduplicated';
  }
  if (n.category === 'like') {
    const key = `notif:cap:like:${n.user_id}:${Math.floor(Date.now() / 3_600_000)}`;
    const [[, count]] = await redis.multi().incr(key).expire(key, 3600).exec();
    if (count > s['notifications.like_pushes_per_hour']) return 'capped';
  }
  return null;
}

/** Push delivery job. Idempotent: a notification is claimed before sending, so retries never double-send. */
export async function deliverPush(notificationId) {
  const claimed = await prisma.tbl_notification.updateMany({
    where: { notification_id: notificationId, delivery_state: 'queued' },
    data: { delivery_state: 'sending' },
  });
  if (!claimed.count) return;
  const n = await prisma.tbl_notification.findUnique({ where: { notification_id: notificationId } });
  const finish = (state) => {
    metrics.pushes.inc({ outcome: state });
    return prisma.tbl_notification.update({ where: { notification_id: notificationId }, data: { delivery_state: state } });
  };

  const [pref, s] = await Promise.all([notificationPreferences(n.user_id), getSettings()]);
  const held = await suppressionReason(n, pref, s);
  if (held) return finish(held);

  const tokens = await prisma.tbl_device_token.findMany({ where: { user_id: n.user_id } });
  if (!tokens.length) return finish('no_device');
  try {
    const result = await pushProvider.send({
      userId: n.user_id,
      tokens: tokens.map((t) => t.token),
      title: n.title,
      body: n.body,
      data: { deepLink: n.deep_link ?? '', category: n.category },
    });
    // Tokens the push service reports as uninstalled or invalid are removed.
    if (result?.invalidTokens?.length) await prisma.tbl_device_token.deleteMany({ where: { token: { in: result.invalidTokens } } });
  } catch (err) {
    await prisma.tbl_notification.update({ where: { notification_id: notificationId }, data: { delivery_state: 'queued' } });
    throw err; // the queue retries with backoff, then keeps the job as a dead letter
  }
  return finish('sent');
}
