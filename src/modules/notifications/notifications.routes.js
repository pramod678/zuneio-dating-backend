import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../common/prisma.js';
import { ok } from '../../common/response.js';
import { cursorQuery, idParam, pageOf, parse } from '../../common/validate.js';
import { badRequest, notFound } from '../../common/errors.js';
import { isValidTimezone, notificationPreferences } from './notifications.service.js';

export const notificationsRouter = Router();

notificationsRouter.get('/', async (req, res) => {
  const { cursor, limit } = parse(cursorQuery, req.query);
  const rows = await prisma.tbl_notification.findMany({
    where: { user_id: req.user.user_id, ...(cursor ? { notification_id: { lt: BigInt(cursor) } } : {}) },
    orderBy: { notification_id: 'desc' },
    take: limit + 1,
  });
  const page = pageOf(rows, limit, (n) => n.notification_id);
  const unread = await prisma.tbl_notification.count({ where: { user_id: req.user.user_id, read_at: null } });
  ok(res, {
    unread,
    nextCursor: page.nextCursor,
    items: page.items.map((n) => ({
      id: n.notification_id.toString(),
      category: n.category,
      title: n.title,
      body: n.body,
      deepLink: n.deep_link,
      read: Boolean(n.read_at),
      createdAt: n.created_date,
    })),
  });
});

notificationsRouter.patch('/:id/read', async (req, res) => {
  const id = parse(idParam, req.params.id);
  const r = await prisma.tbl_notification.updateMany({
    where: { notification_id: id, user_id: req.user.user_id },
    data: { read_at: new Date() },
  });
  if (!r.count) throw notFound();
  ok(res, { read: true });
});

notificationsRouter.post('/read-all', async (req, res) => {
  const r = await prisma.tbl_notification.updateMany({ where: { user_id: req.user.user_id, read_at: null }, data: { read_at: new Date() } });
  ok(res, { read: r.count });
});

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const toMinutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const toClock = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

async function settingsView(userId) {
  const [p, prefs] = await Promise.all([
    notificationPreferences(userId),
    prisma.tbl_user_preference.findUnique({ where: { user_id: userId }, select: { read_receipts_enabled: true, show_active_status: true } }),
  ]);
  return {
    categories: { matches: p.matches, messages: p.messages, likes: p.likes },
    // Safety and account notices cannot be switched off.
    alwaysOn: ['safety', 'account'],
    quietHours: { enabled: p.quiet_hours_enabled, start: toClock(p.quiet_start_minute), end: toClock(p.quiet_end_minute), timezone: p.timezone },
    readReceipts: prefs?.read_receipts_enabled ?? true,
    activeStatus: prefs?.show_active_status ?? true,
  };
}

/** FR-NOTIF-02/04: categories, quiet hours and a clear opt-out; FR-MSG-09 read receipts. */
notificationsRouter.get('/settings', async (req, res) => {
  ok(res, await settingsView(req.user.user_id));
});

notificationsRouter.put('/settings', async (req, res) => {
  const b = parse(
    z.object({
      categories: z.object({ matches: z.boolean(), messages: z.boolean(), likes: z.boolean() }).partial().optional(),
      quietHours: z.object({ enabled: z.boolean(), start: hhmm, end: hhmm, timezone: z.string().min(1).max(64) }).partial().optional(),
      readReceipts: z.boolean().optional(),
      activeStatus: z.boolean().optional(),
    }),
    req.body,
  );
  if (b.quietHours?.timezone && !isValidTimezone(b.quietHours.timezone)) throw badRequest('VALIDATION_FAILED', 'Unknown time zone');
  const userId = req.user.user_id;
  const data = {
    ...b.categories,
    ...(b.quietHours?.enabled !== undefined ? { quiet_hours_enabled: b.quietHours.enabled } : {}),
    ...(b.quietHours?.start ? { quiet_start_minute: toMinutes(b.quietHours.start) } : {}),
    ...(b.quietHours?.end ? { quiet_end_minute: toMinutes(b.quietHours.end) } : {}),
    ...(b.quietHours?.timezone ? { timezone: b.quietHours.timezone } : {}),
  };
  await prisma.$transaction([
    prisma.tbl_notification_preference.upsert({ where: { user_id: userId }, create: { user_id: userId, ...data }, update: data }),
    ...(b.readReceipts === undefined && b.activeStatus === undefined
      ? []
      : (() => {
          const prefs = {
            ...(b.readReceipts === undefined ? {} : { read_receipts_enabled: b.readReceipts }),
            ...(b.activeStatus === undefined ? {} : { show_active_status: b.activeStatus }),
          };
          return [prisma.tbl_user_preference.upsert({ where: { user_id: userId }, create: { user_id: userId, ...prefs }, update: prefs })];
        })()),
  ]);
  ok(res, await settingsView(userId));
});

export const deviceTokenRouter = Router();

deviceTokenRouter.post('/', async (req, res) => {
  const b = parse(
    z.object({ token: z.string().min(10).max(4096), platform: z.enum(['android', 'ios']), deviceId: z.string().max(128).optional() }),
    req.body,
  );
  await prisma.tbl_device_token.upsert({
    where: { token: b.token },
    create: { token: b.token, platform: b.platform, device_id: b.deviceId, user_id: req.user.user_id },
    update: { user_id: req.user.user_id, last_seen_at: new Date(), platform: b.platform, ...(b.deviceId && { device_id: b.deviceId }) },
  });
  ok(res, { registered: true });
});
