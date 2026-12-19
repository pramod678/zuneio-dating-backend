import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { cursorQuery, idParam, pageOf, pageQuery, paginate, parse } from '../../../common/validate.js';
import { conflict, forbidden, notFound } from '../../../common/errors.js';
import { audit } from '../../../common/audit.js';
import { redis } from '../../../common/redis.js';
import { openText } from '../../../common/crypto.js';
import { getSettings } from '../../../common/settings.js';
import { env } from '../../../config/env.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { restrictionOf } from '../../../middleware/auth.js';
import { storage } from '../../../providers/index.js';
import { ageFromDob } from '../../profiles/profile.helpers.js';
import { notify } from '../../notifications/notifications.service.js';
import { reportedStories } from '../../stories/stories.service.js';
import { reportedClubContent } from '../../community/posts.service.js';
import { evidenceContext, OPEN_CASE_STATUSES } from '../../safety/safety.service.js';
import { decryptBody } from '../../chat/message.codec.js';
import { issueEnforcement, reviewMedia } from '../enforcement.service.js';
import { vouchesForStaff } from '../../vouches/vouches.service.js';
import { recheckMedia } from '../../media/media.processor.js';
import { ENFORCEMENT_TYPES, enforcementView, idList } from '../admin.shared.js';

/** Moderation queue, case decisions, reports and photo review. */
export const moderationRouter = Router();

function caseSummary(c) {
  return {
    caseId: c.case_id.toString(),
    subjectUserId: c.subject_user_id.toString(),
    subjectName: c.subject?.profile?.display_name ?? null,
    caseType: c.case_type,
    priority: c.priority,
    status: c.status,
    assignedTo: c.assigned_admin ? { adminId: c.assigned_admin.admin_id.toString(), fullName: c.assigned_admin.full_name } : null,
    reportCount: c._count?.reports ?? undefined,
    origin: c.origin,
    // Automated cases carry signal counts only; message text needs break-glass access.
    signals: c.signals ?? null,
    dueAt: c.due_at,
    overdue: ['open', 'in_review', 'escalated'].includes(c.status) && c.due_at < new Date(),
    createdAt: c.created_date,
    decision: c.decision,
    resolvedAt: c.resolved_at,
  };
}

moderationRouter.get('/moderation/cases', requirePermission('moderation.view'), async (req, res) => {
  const { skip, limit, status, assigned, caseType, priority, origin } = parse(
    pageQuery.extend({
      status: z.enum(['active', 'open', 'in_review', 'escalated', 'actioned', 'dismissed']).default('active'),
      assigned: z.enum(['me', 'unassigned', 'any']).default('any'),
      caseType: z.enum(['child_safety', 'harassment', 'scam', 'content']).optional(),
      priority: z.coerce.number().int().min(0).max(2).optional(),
      origin: z.enum(['automated', 'member_report', 'account_signals']).optional(),
    }),
    req.query,
  );
  const where = {
    status: status === 'active' ? { in: ['open', 'in_review', 'escalated'] } : status,
    ...(assigned === 'me' ? { assigned_admin_id: req.admin.admin_id } : assigned === 'unassigned' ? { assigned_admin_id: null } : {}),
    ...(caseType ? { case_type: caseType } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(origin ? { origin } : {}),
  };
  // Priority queue: most urgent first, then oldest deadline (FR-SAFE-06).
  const { rows, meta } = await paginate(prisma.tbl_moderation_case, {
    where,
    include: { subject: { include: { profile: { select: { display_name: true } } } }, assigned_admin: true, _count: { select: { reports: true } } },
    // Within a priority, auto-flagged cases come first (SRS §3.5).
    orderBy: status === 'active' ? [{ priority: 'asc' }, { origin: 'asc' }, { due_at: 'asc' }, { case_id: 'desc' }] : [{ case_id: 'desc' }],
    skip,
    limit,
  });
  ok(res, { ...meta, items: rows.map(caseSummary) });
});

moderationRouter.get('/moderation/cases/:id', requirePermission('moderation.view'), async (req, res) => {
  const id = parse(idParam, req.params.id);
  const c = await prisma.tbl_moderation_case.findUnique({
    where: { case_id: id },
    include: {
      subject: {
        include: {
          profile: true,
          media: { where: { is_deleted: false }, orderBy: { display_order: 'asc' } },
          prompt_answers: { include: { prompt: true } },
          _count: { select: { reports_received: true } },
        },
      },
      assigned_admin: true,
      reports: { orderBy: { report_id: 'asc' } },
      enforcements: { orderBy: { action_id: 'desc' } },
      _count: { select: { reports: true } },
    },
  });
  if (!c) throw notFound();
  const reasons = await prisma.tbl_report_reason_master.findMany();
  const label = new Map(reasons.map((r) => [r.reason_code, r.label]));
  const priorActions = await prisma.tbl_enforcement_action.count({
    where: { user_id: c.subject_user_id, approval_status: 'approved', case_id: { not: c.case_id } },
  });
  // Reported messages are shown from the encrypted evidence copy; viewing it is logged.
  const evidenceOf = (r) => {
    if (!r.evidence_enc) return null;
    try {
      const entries = JSON.parse(openText(r.evidence_enc, evidenceContext(r.reference_code)));
      // Copied photos, voice notes and videos: a 15-minute link, shown blurred until the moderator opens it.
      return entries.map(({ media, ...e }) =>
        media?.key ? { ...e, media: { kind: media.kind, url: storage.createDownloadUrl(media.key, 900, { contentType: media.mimeType }) } } : e,
      );
    } catch {
      return [];
    }
  };
  if (c.reports.some((r) => r.evidence_enc)) {
    await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'case.evidence_viewed', objectType: 'moderation_case', objectId: id, req });
  }
  ok(res, {
    ...caseSummary(c),
    resolutionNotes: c.resolution_notes,
    subject: {
      userId: c.subject.user_id.toString(),
      displayName: c.subject.profile?.display_name ?? null,
      age: c.subject.profile ? ageFromDob(c.subject.profile.date_of_birth) : null,
      bio: c.subject.profile?.bio ?? null,
      restriction: restrictionOf(c.subject),
      totalReportsReceived: c.subject._count.reports_received,
      priorEnforcementCount: priorActions,
      // Sensitive media is blurred by default in the console (FR-SAFE-16).
      media: c.subject.media.map((m) => ({
        id: m.media_id.toString(),
        status: m.moderation_status,
        url: m.public_key ? storage.createDownloadUrl(m.public_key, 900) : null,
      })),
      vouches: await vouchesForStaff(c.subject.user_id),
      stories: await reportedStories(c.subject.user_id, c.reports.filter((r) => r.content_type === 'story').map((r) => r.content_ref)),
      // Posts and comments in clubs that were reported and are still up.
      club: await reportedClubContent(c.subject.user_id, {
        posts: c.reports.filter((r) => r.content_type === 'post').map((r) => r.content_ref),
        comments: c.reports.filter((r) => r.content_type === 'comment').map((r) => r.content_ref),
      }),
      prompts: c.subject.prompt_answers.map((a) => ({ promptId: a.prompt_id.toString(), prompt: a.prompt.prompt_text, answer: a.answer_text, status: a.moderation_status })),
    },
    reports: c.reports.map((r) => ({
      reportId: r.report_id.toString(),
      referenceCode: r.reference_code,
      reporterUserId: r.reporter_user_id.toString(),
      contentType: r.content_type,
      contentRef: r.content_ref,
      reasonCode: r.reason_code,
      reasonLabel: label.get(r.reason_code) ?? r.reason_code,
      details: r.details,
      evidence: evidenceOf(r),
      createdAt: r.created_date,
    })),
    enforcements: c.enforcements.map(enforcementView),
  });
});

moderationRouter.post('/moderation/cases/:id/assign', requirePermission('moderation.assign'), async (req, res) => {
  const id = parse(idParam, req.params.id);
  const { adminId } = parse(z.object({ adminId: idParam.optional() }), req.body ?? {});
  const assignee = adminId ?? req.admin.admin_id;
  const target = await prisma.tbl_admin_user.findFirst({ where: { admin_id: assignee, status: 'active' } });
  if (!target) throw notFound();
  const c = await prisma.tbl_moderation_case.findUnique({ where: { case_id: id } });
  if (!c || !['open', 'in_review', 'escalated'].includes(c.status)) throw notFound();
  await prisma.tbl_moderation_case.update({
    where: { case_id: id },
    data: { assigned_admin_id: assignee, status: c.status === 'open' ? 'in_review' : c.status },
  });
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'case.assigned', objectType: 'moderation_case', objectId: id, metadata: { assignee: assignee.toString() }, req });
  ok(res, { assigned: true });
});

/** Resolve a case with a decision and reason code (Flow B). Reporters are told it was reviewed. */
moderationRouter.post('/moderation/cases/:id/action', requirePermission('moderation.action'), async (req, res) => {
  const id = parse(idParam, req.params.id);
  const b = parse(
    z.object({
      decision: z.enum(['dismiss', ...ENFORCEMENT_TYPES]),
      reasonCode: z.string().min(2).max(64),
      notes: z.string().trim().max(2000).optional(),
      durationHours: z.number().int().min(1).max(24 * 365).optional(),
      mediaIds: idList,
      promptIds: idList,
      vouchIds: idList,
      storyIds: idList,
      postIds: idList,
      commentIds: idList,
    }),
    req.body,
  );
  const c = await prisma.tbl_moderation_case.findUnique({ where: { case_id: id }, include: { reports: true } });
  if (!c) throw notFound();
  if (!['open', 'in_review', 'escalated'].includes(c.status)) throw conflict('CASE_ALREADY_RESOLVED', 'This case is already resolved');

  let action = null;
  if (b.decision !== 'dismiss') {
    action = await issueEnforcement({
      admin: req.admin,
      permissions: req.permissions,
      userId: c.subject_user_id,
      actionType: b.decision,
      reasonCode: b.reasonCode,
      notes: b.notes,
      durationHours: b.durationHours,
      caseId: id,
      mediaIds: b.mediaIds,
      promptIds: b.promptIds,
      vouchIds: b.vouchIds,
      storyIds: b.storyIds,
      postIds: b.postIds,
      commentIds: b.commentIds,
      req,
    });
  }
  const pendingBan = action?.approval_status === 'pending_approval';
  await prisma.tbl_moderation_case.update({
    where: { case_id: id },
    data: pendingBan
      ? { status: 'escalated', decision: 'permanent_ban_pending', reason_code: b.reasonCode, resolution_notes: b.notes ?? null }
      : {
          status: b.decision === 'dismiss' ? 'dismissed' : 'actioned',
          decision: b.decision,
          reason_code: b.reasonCode,
          resolution_notes: b.notes ?? null,
          resolved_by: req.admin.admin_id,
          resolved_at: new Date(),
        },
  });
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: `case.${b.decision}`, objectType: 'moderation_case', objectId: id, reason: b.reasonCode, req });

  if (!pendingBan) {
    const reporters = [...new Set(c.reports.map((r) => r.reporter_user_id))];
    for (const reporterId of reporters) {
      await notify(reporterId, { category: 'safety', title: 'Report reviewed', body: 'Thank you. Our team has reviewed your report.', deepLink: 'zuneio://safety' });
    }
  }
  ok(res, { status: pendingBan ? 'escalated' : b.decision === 'dismiss' ? 'dismissed' : 'actioned', action: action && enforcementView(action) });
});

moderationRouter.get('/reports', requirePermission('moderation.view'), async (req, res) => {
  const { skip, limit } = parse(pageQuery, req.query);
  const { rows, meta } = await paginate(prisma.tbl_user_report, {
    where: {},
    include: { case: { select: { status: true } } },
    orderBy: { report_id: 'desc' },
    skip,
    limit,
  });
  ok(res, {
    ...meta,
    items: rows.map((r) => ({
      reportId: r.report_id.toString(),
      referenceCode: r.reference_code,
      reporterUserId: r.reporter_user_id.toString(),
      reportedUserId: r.reported_user_id.toString(),
      contentType: r.content_type,
      reasonCode: r.reason_code,
      caseId: r.case_id?.toString() ?? null,
      caseStatus: r.case?.status ?? null,
      createdAt: r.created_date,
    })),
  });
});

const parseAutoCheck = (v) => {
  if (!v) return null;
  try {
    const j = JSON.parse(v);
    return typeof j === 'object' && j ? j : { check: v };
  } catch {
    return { check: v }; // older rows hold a bare decision word
  }
};

const MEDIA_VIEWS = {
  // Waiting for a person: oldest first.
  pending: { where: { moderation_status: 'pending_review' }, orderBy: [{ created_date: 'asc' }, { media_id: 'asc' }] },
  // Live after the automatic check, no person has looked yet: newest first.
  auto_approved: { where: { moderation_status: 'approved', reviewed_by: null }, orderBy: [{ created_date: 'desc' }, { media_id: 'desc' }] },
};

moderationRouter.get('/moderation/media', requirePermission('moderation.media_review'), async (req, res) => {
  const { skip, limit, view } = parse(pageQuery.extend({ view: z.enum(Object.keys(MEDIA_VIEWS)).default('pending') }), req.query);
  const v = MEDIA_VIEWS[view];
  const [{ rows, meta }, pending, autoApproved, settings, checkFailed] = await Promise.all([
    paginate(prisma.tbl_profile_media, {
      where: { ...v.where, is_deleted: false },
      include: { user: { include: { profile: { select: { display_name: true, date_of_birth: true } } } } },
      orderBy: v.orderBy,
      skip,
      limit,
    }),
    prisma.tbl_profile_media.count({ where: { ...MEDIA_VIEWS.pending.where, is_deleted: false } }),
    prisma.tbl_profile_media.count({ where: { ...MEDIA_VIEWS.auto_approved.where, is_deleted: false } }),
    getSettings(),
    prisma.tbl_profile_media.count({ where: { moderation_status: 'pending_review', is_deleted: false, auto_check_result: { contains: '"error"' } } }),
  ]);
  ok(res, {
    ...meta,
    view,
    counts: { pending, autoApproved, checkFailed },
    autoApprove: { mode: Number(settings['media.auto_approve_mode'] ?? 1), contentCheck: env.MODERATION_PROVIDER },
    items: rows.map((m) => ({
      autoCheck: parseAutoCheck(m.auto_check_result),
      mediaId: m.media_id.toString(),
      userId: m.user_id.toString(),
      displayName: m.user.profile?.display_name ?? null,
      age: m.user.profile ? ageFromDob(m.user.profile.date_of_birth) : null,
      url: storage.createDownloadUrl(m.public_key, 900),
      uploadedAt: m.created_date,
    })),
  });
});

/**
 * Re-runs the content check for photos waiting because it failed (e.g. a model failed to load).
 * Up to 50 per call, oldest first; returns how many were approved, rejected or still waiting.
 */
moderationRouter.post('/moderation/media/recheck', requirePermission('moderation.media_review'), async (req, res) => {
  if (env.MODERATION_PROVIDER === 'manual') throw conflict('MEDIA_NO_CONTENT_CHECK', 'No content check is configured on this server (MODERATION_PROVIDER=manual)');
  const rows = await prisma.tbl_profile_media.findMany({
    where: { moderation_status: 'pending_review', is_deleted: false, auto_check_result: { contains: '"error"' } },
    select: { media_id: true },
    orderBy: { media_id: 'asc' },
    take: 50,
  });
  const result = { checked: 0, approved: 0, rejected: 0, waiting: 0, error: null };
  for (const { media_id } of rows) {
    const r = await recheckMedia(media_id);
    if (!r) continue;
    result.checked += 1;
    if (r.status === 'approved') result.approved += 1;
    else if (r.status === 'rejected') result.rejected += 1;
    else result.waiting += 1;
    if (r.error) {
      result.error = r.error; // the check is still failing: stop rather than hammer the API
      break;
    }
  }
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'media.recheck_run', objectType: 'media', metadata: result, req });
  ok(res, result);
});

moderationRouter.post('/moderation/media/:id/decision', requirePermission('moderation.media_review'), async (req, res) => {
  const mediaId = parse(idParam, req.params.id);
  const { approve, reasonCode } = parse(
    z.object({ approve: z.boolean(), reasonCode: z.string().min(2).max(64).optional() }).refine((b) => b.approve || b.reasonCode, {
      message: 'A reason is required when rejecting',
      path: ['reasonCode'],
    }),
    req.body,
  );
  await reviewMedia({ admin: req.admin, mediaId, approve, reasonCode, req });
  ok(res, { reviewed: true });
});

// ───────────────────────────────────────────── Break-glass message access

/**
 * Time-limited access to a case subject's conversations (SRS §4): only for an open case, with
 * a mandatory reason, an expiry and an audit entry for opening, every read and closing.
 */
const breakGlass = requirePermission('messages.break_glass');
const grantKey = (adminId, caseId) => `bg:${adminId}:${caseId}`;

async function activeGrant(req, caseId) {
  const raw = await redis.get(grantKey(req.admin.admin_id, caseId));
  return raw ? JSON.parse(raw) : null;
}

async function openCase(caseId) {
  const c = await prisma.tbl_moderation_case.findUnique({ where: { case_id: caseId } });
  if (!c) throw notFound();
  return c;
}

async function requireGrant(req, caseId) {
  const c = await openCase(caseId);
  const grant = OPEN_CASE_STATUSES.includes(c.status) ? await activeGrant(req, caseId) : null;
  if (!grant) throw forbidden('BREAK_GLASS_REQUIRED', 'Open break-glass access for this case first');
  return c;
}

moderationRouter.get('/moderation/cases/:id/break-glass', breakGlass, async (req, res) => {
  const grant = await activeGrant(req, parse(idParam, req.params.id));
  ok(res, { active: Boolean(grant), expiresAt: grant?.expiresAt ?? null, reason: grant?.reason ?? null });
});

moderationRouter.post('/moderation/cases/:id/break-glass', breakGlass, async (req, res) => {
  const caseId = parse(idParam, req.params.id);
  const max = (await getSettings())['break_glass.max_minutes'];
  const { reason, minutes } = parse(z.object({ reason: z.string().trim().min(10).max(500), minutes: z.number().int().min(5).max(max).default(30) }), req.body);
  const c = await openCase(caseId);
  if (!OPEN_CASE_STATUSES.includes(c.status)) throw conflict('CASE_NOT_OPEN', 'Break-glass access is only available for open cases');
  const expiresAt = new Date(Date.now() + minutes * 60_000).toISOString();
  await redis.set(grantKey(req.admin.admin_id, caseId), JSON.stringify({ reason, expiresAt }), 'EX', minutes * 60);
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'messages.break_glass_opened', objectType: 'moderation_case', objectId: caseId, reason, metadata: { minutes }, req });
  ok(res, { active: true, expiresAt, reason }, 201);
});

moderationRouter.delete('/moderation/cases/:id/break-glass', breakGlass, async (req, res) => {
  const caseId = parse(idParam, req.params.id);
  if (await redis.del(grantKey(req.admin.admin_id, caseId))) {
    await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'messages.break_glass_closed', objectType: 'moderation_case', objectId: caseId, req });
  }
  ok(res, { active: false });
});

moderationRouter.get('/moderation/cases/:id/conversations', breakGlass, async (req, res) => {
  const c = await requireGrant(req, parse(idParam, req.params.id));
  const subject = c.subject_user_id;
  const { skip, limit } = parse(pageQuery, req.query);
  const { rows, meta } = await paginate(prisma.tbl_conversation, {
    where: { match: { OR: [{ user_low_id: subject }, { user_high_id: subject }] } },
    include: {
      match: { include: { user_low: { include: { profile: { select: { display_name: true } } } }, user_high: { include: { profile: { select: { display_name: true } } } } } },
      _count: { select: { messages: true } },
    },
    orderBy: [{ last_message_at: 'desc' }, { conversation_id: 'desc' }],
    skip,
    limit,
  });
  ok(res, {
    ...meta,
    items: rows.map((conv) => {
      const other = conv.match.user_low_id === subject ? conv.match.user_high : conv.match.user_low;
      return {
        conversationId: conv.conversation_id.toString(),
        counterpart: { userId: other.user_id.toString(), displayName: other.profile?.display_name ?? null },
        open: conv.is_open,
        matchStatus: conv.match.status,
        messageCount: conv._count.messages,
        lastMessageAt: conv.last_message_at,
      };
    }),
  });
});

moderationRouter.get('/moderation/cases/:id/conversations/:conversationId/messages', breakGlass, async (req, res) => {
  const caseId = parse(idParam, req.params.id);
  const c = await requireGrant(req, caseId);
  const conversationId = parse(idParam, req.params.conversationId);
  const { cursor, limit } = parse(cursorQuery, req.query);
  const conv = await prisma.tbl_conversation.findFirst({
    where: { conversation_id: conversationId, match: { OR: [{ user_low_id: c.subject_user_id }, { user_high_id: c.subject_user_id }] } },
  });
  if (!conv) throw notFound();
  const rows = await prisma.tbl_message.findMany({
    where: { conversation_id: conversationId, ...(cursor ? { message_id: { lt: BigInt(cursor) } } : {}) },
    orderBy: { message_id: 'desc' },
    take: limit + 1,
  });
  const page = pageOf(rows, limit, (m) => m.message_id);
  await audit({
    actorType: 'admin',
    actorId: req.admin.admin_id,
    action: 'messages.break_glass_read',
    objectType: 'conversation',
    objectId: conversationId,
    metadata: { caseId: caseId.toString(), count: page.items.length },
    req,
  });
  ok(res, {
    nextCursor: page.nextCursor,
    items: page.items.map((m) => ({
      messageId: m.message_id.toString(),
      fromSubject: m.sender_user_id === c.subject_user_id,
      senderId: m.sender_user_id.toString(),
      body: decryptBody(m),
      flags: m.safety_flags,
      sentAt: m.created_date,
      deleted: m.is_deleted,
    })),
  });
});
