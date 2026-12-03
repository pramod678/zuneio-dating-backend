import { z } from 'zod';
import { prisma } from '../../common/prisma.js';
import { audit } from '../../common/audit.js';
import { badRequest, conflict, notFound } from '../../common/errors.js';
import { logger } from '../../common/logger.js';
import { enqueue, enqueueMany } from '../../jobs/queue.js';

/**
 * Staff notification campaigns. A campaign becomes one in-app notice per member in the audience
 * (and a push, unless `send_push` is off), written in batches by a background job that can resume.
 *
 * - announcement: service news (new feature, policy change, outage). Every eligible member.
 * - promotion: offers and marketing. Only members whose latest "News and offers" consent is granted;
 *   pushes wait out the member's quiet hours (see suppressionReason in notifications.service.js).
 */
export const CAMPAIGN_KINDS = {
  announcement: { label: 'Announcement', hint: 'Service news every eligible member should see: new features, policy changes, outages.' },
  promotion: { label: 'Promotion', hint: 'Offers and marketing. Sent only to members who opted in to “News and offers”.' },
};

/** Screens a notice can open in the app (mobile_flutter/lib/core/deep_links.dart). */
export const DEEP_LINKS = [
  { value: 'zuneio://discover', label: 'Discover' },
  { value: 'zuneio://matches', label: 'Matches' },
  { value: 'zuneio://premium', label: 'Premium plans' },
  { value: 'zuneio://verification', label: 'Photo verification' },
  { value: 'zuneio://invite', label: 'Invite friends' },
  { value: 'zuneio://profile/photos', label: 'Profile photos' },
  { value: 'zuneio://account', label: 'Account settings' },
  { value: 'zuneio://safety', label: 'Safety centre' },
];

const GENDERS = ['woman', 'man', 'non_binary', 'other'];
const BATCH = 500;

export const audienceSchema = z
  .object({
    /** Specific members by ID (a test send, or a short list). Other filters still apply. */
    userIds: z.array(z.string().regex(/^\d{1,19}$/)).max(1000).optional(),
    joinedWithinDays: z.number().int().min(1).max(3650).optional(),
    activeWithinDays: z.number().int().min(1).max(3650).optional(),
    inactiveDays: z.number().int().min(1).max(3650).optional(),
    genders: z.array(z.enum(GENDERS)).max(GENDERS.length).optional(),
    cityId: z.string().regex(/^\d{1,19}$/).optional(),
    subscribers: z.enum(['any', 'subscribers', 'free']).default('any'),
    verified: z.boolean().optional(),
  })
  .strict();

export const campaignBody = z
  .object({
    kind: z.enum(Object.keys(CAMPAIGN_KINDS)),
    title: z.string().trim().min(3).max(80),
    body: z.string().trim().min(3).max(500),
    deepLink: z.enum(DEEP_LINKS.map((d) => d.value)).nullable().optional(),
    sendPush: z.boolean().default(true),
    audience: audienceSchema,
    /** Send later; omitted or in the past means now. At most 30 days ahead. */
    scheduledAt: z.coerce.date().optional(),
  })
  .strict();

/** Members whose latest marketing consent is a grant (the default is not granted). */
async function marketingOptIns() {
  const rows = await prisma.$queryRaw`
    SELECT user_id FROM (
      SELECT DISTINCT ON (user_id) user_id, granted FROM tbl_consent_record
      WHERE purpose = 'marketing' ORDER BY user_id, consent_id DESC
    ) latest WHERE granted`;
  return rows.map((r) => r.user_id);
}

/** Prisma filter on tbl_user_master for a kind and audience. Only active, unbanned members are ever included. */
export async function audienceWhere(kind, a) {
  const now = Date.now();
  const day = 86_400_000;
  const and = [{ account_status: 'active', banned_at: null, is_deleted: false }];
  if (a.userIds?.length) and.push({ user_id: { in: a.userIds.map(BigInt) } });
  if (a.joinedWithinDays) and.push({ created_date: { gte: new Date(now - a.joinedWithinDays * day) } });
  if (a.activeWithinDays) and.push({ last_active_at: { gte: new Date(now - a.activeWithinDays * day) } });
  if (a.inactiveDays) and.push({ OR: [{ last_active_at: { lt: new Date(now - a.inactiveDays * day) } }, { last_active_at: null }] });
  if (a.genders?.length) and.push({ profile: { gender: { in: a.genders } } });
  if (a.cityId) and.push({ waitlist_entry: { city_id: BigInt(a.cityId) } });
  if (a.verified !== undefined) and.push({ photo_verified_at: a.verified ? { not: null } : null });
  if (a.subscribers !== 'any') {
    const live = { status: { in: ['active', 'grace_period'] }, expires_at: { gt: new Date(now) } };
    and.push(a.subscribers === 'subscribers' ? { subscriptions: { some: live } } : { subscriptions: { none: live } });
  }
  if (kind === 'promotion') and.push({ user_id: { in: await marketingOptIns() } });
  return { AND: and };
}

export async function countAudience(kind, audience) {
  const a = audienceSchema.parse(audience);
  const where = await audienceWhere(kind, a);
  const [members, withDevice] = await Promise.all([
    prisma.tbl_user_master.count({ where }),
    prisma.tbl_user_master.count({ where: { AND: [where, { device_tokens: { some: {} } }] } }),
  ]);
  return { members, withDevice };
}

export async function createCampaign(admin, b, req) {
  const now = new Date();
  if (b.scheduledAt && b.scheduledAt.getTime() > now.getTime() + 30 * 86_400_000) throw badRequest('CAMPAIGN_TOO_FAR', 'Schedule at most 30 days ahead');
  const later = b.scheduledAt && b.scheduledAt.getTime() > now.getTime() + 60_000;
  const { members } = await countAudience(b.kind, b.audience);
  if (members === 0) throw badRequest('CAMPAIGN_EMPTY_AUDIENCE', 'No members match this audience');
  const c = await prisma.tbl_notification_campaign.create({
    data: {
      kind: b.kind,
      title: b.title,
      body: b.body,
      deep_link: b.deepLink ?? null,
      send_push: b.sendPush,
      audience: b.audience,
      status: later ? 'scheduled' : 'queued',
      scheduled_at: later ? b.scheduledAt : null,
      created_by: admin.admin_id,
    },
  });
  await audit({ actorType: 'admin', actorId: admin.admin_id, action: later ? 'notifications.campaign_scheduled' : 'notifications.campaign_sent', objectType: 'notification_campaign', objectId: c.campaign_id, metadata: { kind: b.kind, title: b.title, audience: b.audience, estimated: members, scheduledAt: c.scheduled_at }, req });
  if (!later) await enqueue('notification.campaign', { campaignId: c.campaign_id.toString() });
  return c;
}

export async function cancelCampaign(admin, campaignId, req) {
  const { count } = await prisma.tbl_notification_campaign.updateMany({
    where: { campaign_id: campaignId, status: { in: ['scheduled', 'queued'] } },
    data: { status: 'cancelled', cancelled_by: admin.admin_id, completed_at: new Date() },
  });
  if (!count) {
    const c = await prisma.tbl_notification_campaign.findUnique({ where: { campaign_id: campaignId } });
    if (!c) throw notFound('CAMPAIGN_NOT_FOUND', 'No such campaign');
    throw conflict('CAMPAIGN_NOT_CANCELLABLE', 'Only a scheduled or queued campaign can be cancelled; this one has already started');
  }
  await audit({ actorType: 'admin', actorId: admin.admin_id, action: 'notifications.campaign_cancelled', objectType: 'notification_campaign', objectId: campaignId, req });
}

/**
 * Job: writes the campaign's notices in batches of 500 members (ordered by user_id) and queues
 * their pushes. Progress is saved after each batch, so a retried job resumes where it stopped.
 */
export async function runCampaign(campaignId) {
  const claimed = await prisma.tbl_notification_campaign.updateMany({
    where: { campaign_id: campaignId, status: { in: ['queued', 'sending'] } },
    data: { status: 'sending', started_at: new Date() },
  });
  if (!claimed.count) return; // cancelled, finished, or still scheduled
  const c = await prisma.tbl_notification_campaign.findUnique({ where: { campaign_id: campaignId } });
  try {
    const where = await audienceWhere(c.kind, audienceSchema.parse(c.audience));
    let after = c.last_user_id;
    let sent = c.recipient_count;
    for (;;) {
      const ids = await prisma.tbl_user_master.findMany({
        where: { AND: [where, ...(after ? [{ user_id: { gt: after } }] : [])] },
        select: { user_id: true },
        orderBy: { user_id: 'asc' },
        take: BATCH,
      });
      if (!ids.length) break;
      const created = await prisma.tbl_notification.createManyAndReturn({
        data: ids.map(({ user_id }) => ({
          user_id,
          category: c.kind,
          title: c.title,
          body: c.body,
          deep_link: c.deep_link,
          campaign_id: c.campaign_id,
          delivery_state: c.send_push ? 'queued' : 'in_app_only',
        })),
        select: { notification_id: true },
      });
      after = ids[ids.length - 1].user_id;
      sent += created.length;
      await prisma.tbl_notification_campaign.update({ where: { campaign_id: campaignId }, data: { last_user_id: after, recipient_count: sent } });
      if (c.send_push) await enqueueMany('notification.push', created.map((n) => ({ notificationId: n.notification_id.toString() })));
    }
    await prisma.tbl_notification_campaign.update({ where: { campaign_id: campaignId }, data: { status: 'sent', completed_at: new Date(), error: null } });
  } catch (err) {
    logger.error({ err, campaignId: campaignId.toString() }, 'notification campaign failed');
    // Left as "sending": the queue retries and the job resumes after last_user_id.
    await prisma.tbl_notification_campaign.update({ where: { campaign_id: campaignId }, data: { error: String(err.message ?? err).slice(0, 500) } });
    throw err;
  }
}

/** Scheduled: starts campaigns whose time has come. */
export async function campaignSweep(now = new Date()) {
  const due = await prisma.tbl_notification_campaign.findMany({ where: { status: 'scheduled', scheduled_at: { lte: now } }, select: { campaign_id: true } });
  for (const { campaign_id } of due) {
    const { count } = await prisma.tbl_notification_campaign.updateMany({ where: { campaign_id, status: 'scheduled' }, data: { status: 'queued' } });
    if (count) await enqueue('notification.campaign', { campaignId: campaign_id.toString() });
  }
  return due.length;
}
