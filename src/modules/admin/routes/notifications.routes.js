import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { idParam, pageQuery, paginate, parse } from '../../../common/validate.js';
import { notFound } from '../../../common/errors.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import {
  audienceSchema,
  CAMPAIGN_KINDS,
  campaignBody,
  cancelCampaign,
  countAudience,
  createCampaign,
  DEEP_LINKS,
  runCampaign,
} from '../../notifications/campaigns.service.js';

/** Notifications page: delivery overview, campaigns to a filtered audience, and campaign results. */
export const notificationsAdminRouter = Router();
const guard = requirePermission('notifications.manage');

const STATUSES = ['scheduled', 'queued', 'sending', 'sent', 'cancelled', 'failed'];

async function adminNames(ids) {
  const list = [...new Set(ids.filter(Boolean).map(String))];
  if (!list.length) return new Map();
  const rows = await prisma.tbl_admin_user.findMany({ where: { admin_id: { in: list.map(BigInt) } }, select: { admin_id: true, full_name: true } });
  return new Map(rows.map((r) => [r.admin_id.toString(), r.full_name]));
}

function campaignView(c, names) {
  return {
    campaignId: c.campaign_id.toString(),
    kind: c.kind,
    title: c.title,
    body: c.body,
    deepLink: c.deep_link,
    sendPush: c.send_push,
    audience: c.audience,
    status: c.status,
    scheduledAt: c.scheduled_at,
    startedAt: c.started_at,
    completedAt: c.completed_at,
    recipients: c.recipient_count,
    error: c.error,
    createdBy: names.get(c.created_by.toString()) ?? `Staff #${c.created_by}`,
    cancelledBy: c.cancelled_by ? (names.get(c.cancelled_by.toString()) ?? `Staff #${c.cancelled_by}`) : null,
    createdAt: c.created_date,
  };
}

/** Everything the compose form needs: kinds, screens to open, cities, genders. */
notificationsAdminRouter.get('/notifications/options', guard, async (req, res) => {
  const cities = await prisma.tbl_city_master.findMany({ where: { is_deleted: false }, select: { city_id: true, name: true }, orderBy: { name: 'asc' } });
  ok(res, {
    kinds: Object.entries(CAMPAIGN_KINDS).map(([value, k]) => ({ value, ...k })),
    deepLinks: DEEP_LINKS,
    cities: cities.map((c) => ({ value: c.city_id.toString(), label: c.name })),
    genders: [
      { value: 'woman', label: 'Women' },
      { value: 'man', label: 'Men' },
      { value: 'non_binary', label: 'Non-binary' },
      { value: 'other', label: 'Other' },
    ],
  });
});

/** Delivery over the last N days, by outcome and by category, plus reach. */
notificationsAdminRouter.get('/notifications/overview', guard, async (req, res) => {
  const { days } = parse(z.object({ days: z.coerce.number().int().min(1).max(90).default(7) }), req.query);
  const since = new Date(Date.now() - days * 86_400_000);
  const where = { created_date: { gte: since } };
  const [byState, byCategory, read, total, withDevice, active, scheduled, optIns] = await Promise.all([
    prisma.tbl_notification.groupBy({ by: ['delivery_state'], where, _count: { _all: true } }),
    prisma.tbl_notification.groupBy({ by: ['category'], where, _count: { _all: true } }),
    prisma.tbl_notification.count({ where: { ...where, read_at: { not: null } } }),
    prisma.tbl_notification.count({ where }),
    prisma.tbl_user_master.count({ where: { account_status: 'active', is_deleted: false, device_tokens: { some: {} } } }),
    prisma.tbl_user_master.count({ where: { account_status: 'active', is_deleted: false } }),
    prisma.tbl_notification_campaign.count({ where: { status: 'scheduled' } }),
    countAudience('promotion', {}),
  ]);
  ok(res, {
    days,
    total,
    read,
    byState: Object.fromEntries(byState.map((r) => [r.delivery_state, r._count._all])),
    byCategory: Object.fromEntries(byCategory.map((r) => [r.category, r._count._all])),
    reach: { activeMembers: active, withPushDevice: withDevice, marketingOptIns: optIns.members },
    scheduledCampaigns: scheduled,
  });
});

/** How many members a draft would reach, before sending. */
notificationsAdminRouter.post('/notifications/audience', guard, async (req, res) => {
  const { kind, audience } = parse(z.object({ kind: z.enum(Object.keys(CAMPAIGN_KINDS)), audience: audienceSchema }), req.body);
  ok(res, await countAudience(kind, audience));
});

notificationsAdminRouter.get('/notifications/campaigns', guard, async (req, res) => {
  const { skip, limit, status, kind } = parse(pageQuery.extend({ status: z.enum(STATUSES).optional(), kind: z.enum(Object.keys(CAMPAIGN_KINDS)).optional() }), req.query);
  const { rows, meta } = await paginate(prisma.tbl_notification_campaign, {
    where: { ...(status && { status }), ...(kind && { kind }) },
    orderBy: { campaign_id: 'desc' },
    skip,
    limit,
  });
  const names = await adminNames(rows.flatMap((c) => [c.created_by, c.cancelled_by]));
  ok(res, { ...meta, items: rows.map((c) => campaignView(c, names)) });
});

notificationsAdminRouter.get('/notifications/campaigns/:id', guard, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const c = await prisma.tbl_notification_campaign.findUnique({ where: { campaign_id: id } });
  if (!c) throw notFound('CAMPAIGN_NOT_FOUND', 'No such campaign');
  const [byState, read, names] = await Promise.all([
    prisma.tbl_notification.groupBy({ by: ['delivery_state'], where: { campaign_id: id }, _count: { _all: true } }),
    prisma.tbl_notification.count({ where: { campaign_id: id, read_at: { not: null } } }),
    adminNames([c.created_by, c.cancelled_by]),
  ]);
  ok(res, { ...campaignView(c, names), delivery: Object.fromEntries(byState.map((r) => [r.delivery_state, r._count._all])), read });
});

/** The members a campaign reached, with each one's delivery outcome. */
notificationsAdminRouter.get('/notifications/campaigns/:id/recipients', guard, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const { skip, limit, state } = parse(pageQuery.extend({ state: z.string().regex(/^[a-z_]+$/).max(30).optional() }), req.query);
  const { rows, meta } = await paginate(prisma.tbl_notification, {
    where: { campaign_id: id, ...(state && { delivery_state: state }) },
    include: { user: { select: { user_id: true, profile: { select: { display_name: true } } } } },
    orderBy: { notification_id: 'asc' },
    skip,
    limit,
  });
  ok(res, {
    ...meta,
    items: rows.map((n) => ({
      notificationId: n.notification_id.toString(),
      userId: n.user_id.toString(),
      name: n.user.profile?.display_name ?? null,
      delivery: n.delivery_state,
      readAt: n.read_at,
      createdAt: n.created_date,
    })),
  });
});

notificationsAdminRouter.post('/notifications/campaigns', guard, async (req, res) => {
  const b = parse(campaignBody, req.body);
  const c = await createCampaign(req.admin, b, req);
  ok(res, campaignView(c, await adminNames([c.created_by])), 201);
});

notificationsAdminRouter.post('/notifications/campaigns/:id/cancel', guard, async (req, res) => {
  const id = parse(idParam, req.params.id);
  await cancelCampaign(req.admin, id, req);
  ok(res, { cancelled: true });
});

/** Re-runs a campaign stuck in "sending" (worker stopped mid-way): it resumes after the last member reached. */
notificationsAdminRouter.post('/notifications/campaigns/:id/resume', guard, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const c = await prisma.tbl_notification_campaign.findUnique({ where: { campaign_id: id } });
  if (!c) throw notFound('CAMPAIGN_NOT_FOUND', 'No such campaign');
  if (!['sending', 'queued'].includes(c.status)) return ok(res, { resumed: false });
  // Runs here rather than on the queue, so it works even while the worker is down.
  setImmediate(() => runCampaign(id).catch(() => {}));
  ok(res, { resumed: true });
});
