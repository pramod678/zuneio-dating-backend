import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { pageQuery, paginate, parse } from '../../../common/validate.js';
import { badRequest, forbidden, notFound } from '../../../common/errors.js';
import { audit } from '../../../common/audit.js';
import { hasPermission } from '../../../middleware/adminAuth.js';
import { enforcementView, mask } from '../admin.shared.js';

/**
 * Read-only data explorer: every member-related table as a paged list, optionally narrowed to
 * one member (the member page's Activity tabs use the same sections). Message bodies, like
 * notes, OTP codes and refresh tokens are never returned; conversations stay behind break-glass.
 */
export const dataRouter = Router();

const who = { select: { user_id: true, profile: { select: { display_name: true } } } };
const person = (u, id) => ({ userId: (u?.user_id ?? id)?.toString() ?? null, name: u?.profile?.display_name ?? null });
const str = (v) => (v === null || v === undefined ? null : v.toString());

/** where(userId, direction) builds the filter; direction is 'sent'/'received' (or 'made'/'received') where it applies. */
export const SECTIONS = {
  sessions: {
    label: 'Sign-in sessions',
    permission: 'users.view',
    model: 'tbl_user_session',
    id: 'session_id',
    where: (userId, _d, f) => ({ ...(userId && { user_id: userId }), ...(f.active && { revoked_at: null, expires_at: { gt: new Date() } }) }),
    include: { user: who },
    view: (r, pii) => ({
      id: str(r.session_id),
      member: person(r.user),
      device: r.device_name,
      platform: r.platform,
      ip: pii ? r.ip_address : mask(r.ip_address),
      lastActivityAt: r.last_activity_at,
      expiresAt: r.expires_at,
      revokedAt: r.revoked_at,
      revokedReason: r.revoked_reason,
      active: !r.revoked_at && r.expires_at > new Date(),
      createdAt: r.created_date,
    }),
  },
  devices: {
    label: 'Push devices',
    permission: 'users.view',
    model: 'tbl_device_token',
    id: 'device_token_id',
    where: (userId) => (userId ? { user_id: userId } : {}),
    include: { user: who },
    view: (r) => ({ id: str(r.device_token_id), member: person(r.user), platform: r.platform, deviceId: r.device_id, token: mask(r.token, 4), lastSeenAt: r.last_seen_at, createdAt: r.created_date }),
  },
  likes: {
    label: 'Likes',
    permission: 'users.view',
    model: 'tbl_user_like',
    id: 'like_id',
    directional: true,
    where: (userId, d) => (!userId ? {} : d === 'received' ? { target_user_id: userId } : { actor_user_id: userId }),
    include: { actor: who, target: who },
    view: (r) => ({
      id: str(r.like_id),
      from: person(r.actor),
      to: person(r.target),
      type: r.action_type,
      paidWithCredit: r.paid_with_credit,
      hasNote: Boolean(r.note_enc),
      likedItem: r.liked_item?.type ?? null,
      createdAt: r.created_date,
    }),
  },
  passes: {
    label: 'Passes',
    permission: 'users.view',
    model: 'tbl_user_pass_history',
    id: 'pass_id',
    where: (userId) => (userId ? { actor_user_id: userId } : {}),
    include: { actor: who },
    view: (r) => ({ id: str(r.pass_id), from: person(r.actor), to: person(null, r.target_user_id), createdAt: r.created_date }),
  },
  matches: {
    label: 'Matches',
    permission: 'users.view',
    model: 'tbl_match_master',
    id: 'match_id',
    where: (userId, _d, f) => ({ ...(userId && { OR: [{ user_low_id: userId }, { user_high_id: userId }] }), ...(f.status && { status: f.status }) }),
    include: { user_low: who, user_high: who, conversation: { select: { conversation_id: true, is_open: true, last_message_at: true, _count: { select: { messages: true, calls: true } } } } },
    view: (r) => ({
      id: str(r.match_id),
      memberA: person(r.user_low),
      memberB: person(r.user_high),
      status: r.status,
      matchedAt: r.matched_at,
      unmatchedAt: r.unmatched_at,
      unmatchedBy: str(r.unmatched_by),
      conversationId: str(r.conversation?.conversation_id),
      conversationOpen: r.conversation?.is_open ?? false,
      messages: r.conversation?._count.messages ?? 0,
      calls: r.conversation?._count.calls ?? 0,
      lastMessageAt: r.conversation?.last_message_at ?? null,
    }),
  },
  blocks: {
    label: 'Blocks',
    permission: 'users.view',
    model: 'tbl_user_block',
    id: 'block_id',
    directional: true,
    where: (userId, d) => (!userId ? {} : d === 'received' ? { blocked_user_id: userId } : { blocker_user_id: userId }),
    include: { blocker: who, blocked: who },
    view: (r) => ({ id: str(r.block_id), from: person(r.blocker), to: person(r.blocked), createdAt: r.created_date }),
  },
  reports: {
    label: 'Reports',
    permission: 'moderation.view',
    model: 'tbl_user_report',
    id: 'report_id',
    directional: true,
    where: (userId, d) => (!userId ? {} : d === 'received' ? { reported_user_id: userId } : { reporter_user_id: userId }),
    include: { reporter: who, reported: who, case: { select: { status: true } } },
    view: (r) => ({
      id: str(r.report_id),
      reference: r.reference_code,
      from: person(r.reporter),
      to: person(r.reported),
      contentType: r.content_type,
      reasonCode: r.reason_code,
      details: r.details,
      caseId: str(r.case_id),
      caseStatus: r.case?.status ?? null,
      createdAt: r.created_date,
    }),
  },
  enforcement: {
    label: 'Enforcement actions',
    permission: 'users.view',
    model: 'tbl_enforcement_action',
    id: 'action_id',
    where: (userId, _d, f) => ({ ...(userId && { user_id: userId }), ...(f.status && { approval_status: f.status }) }),
    include: { user: who },
    view: (r) => ({ id: str(r.action_id), member: person(r.user), ...enforcementView(r) }),
  },
  cases: {
    label: 'Moderation cases',
    permission: 'users.view',
    model: 'tbl_moderation_case',
    id: 'case_id',
    where: (userId, _d, f) => ({ ...(userId && { subject_user_id: userId }), ...(f.status && { status: f.status }) }),
    include: { subject: who, _count: { select: { reports: true } } },
    view: (r) => ({ id: str(r.case_id), member: person(r.subject), caseType: r.case_type, status: r.status, priority: r.priority, origin: r.origin, reports: r._count.reports, dueAt: r.due_at, createdAt: r.created_date }),
  },
  calls: {
    label: 'Calls',
    permission: 'users.view',
    model: 'tbl_call',
    id: 'call_id',
    where: (userId) => (userId ? { OR: [{ caller_user_id: userId }, { callee_user_id: userId }] } : {}),
    include: { caller: who, callee: who },
    view: (r) => ({
      id: str(r.call_id),
      from: person(r.caller),
      to: person(r.callee),
      media: r.media,
      status: r.status,
      endReason: r.end_reason,
      answeredAt: r.answered_at,
      endedAt: r.ended_at,
      durationSeconds: r.answered_at && r.ended_at ? Math.round((r.ended_at - r.answered_at) / 1000) : null,
      createdAt: r.created_date,
    }),
  },
  notifications: {
    label: 'Notifications',
    permission: 'users.view',
    model: 'tbl_notification',
    id: 'notification_id',
    where: (userId) => (userId ? { user_id: userId } : {}),
    include: { user: who },
    view: (r) => ({ id: str(r.notification_id), member: person(r.user), category: r.category, title: r.title, body: r.body, deepLink: r.deep_link, delivery: r.delivery_state, readAt: r.read_at, createdAt: r.created_date }),
  },
  consents: {
    label: 'Consents',
    permission: 'users.view',
    model: 'tbl_consent_record',
    id: 'consent_id',
    where: (userId) => (userId ? { user_id: userId } : {}),
    include: { user: who },
    view: (r) => ({ id: str(r.consent_id), member: person(r.user), purpose: r.purpose, version: r.notice_version, granted: r.granted, createdAt: r.created_date }),
  },
  subscriptions: {
    label: 'Subscriptions',
    permission: 'finance.view',
    model: 'tbl_user_subscription',
    id: 'subscription_id',
    where: (userId, _d, f) => ({ ...(userId && { user_id: userId }), ...(f.status && { status: f.status }) }),
    include: { user: who, plan: { select: { name: true } }, product: { select: { store_product_id: true } } },
    view: (r) => ({
      id: str(r.subscription_id),
      member: person(r.user),
      plan: r.plan?.name ?? null,
      product: r.product?.store_product_id ?? null,
      platform: r.platform,
      status: r.status,
      startedAt: r.started_at,
      expiresAt: r.expires_at,
      willRenew: r.will_renew,
      cancelledAt: r.cancelled_at,
    }),
  },
  transactions: {
    label: 'Transactions',
    permission: 'finance.view',
    model: 'tbl_payment_transaction',
    id: 'transaction_id',
    where: (userId) => (userId ? { user_id: userId } : {}),
    include: { user: who, product: { select: { store_product_id: true } } },
    view: (r) => ({
      id: str(r.transaction_id),
      member: person(r.user, r.user_id),
      product: r.product?.store_product_id ?? null,
      platform: r.platform,
      kind: r.kind,
      amount: r.amount_micros === null ? null : Number(r.amount_micros) / 1_000_000,
      currency: r.currency,
      status: r.status,
      test: r.test_purchase,
      purchasedAt: r.purchased_at,
      refundedAt: r.refunded_at,
    }),
  },
  credits: {
    label: 'Credits',
    permission: 'finance.view',
    model: 'tbl_user_credit',
    id: 'credit_id',
    where: (userId) => (userId ? { user_id: userId } : {}),
    include: { user: who },
    view: (r) => ({
      id: str(r.credit_id),
      member: person(r.user),
      type: r.credit_type,
      source: r.source,
      quantity: r.quantity,
      remaining: r.remaining,
      expiresAt: r.expires_at,
      revokedAt: r.revoked_at,
      usable: !r.revoked_at && r.remaining > 0 && r.expires_at > new Date(),
      createdAt: r.created_date,
    }),
  },
  boosts: {
    label: 'Boosts',
    permission: 'finance.view',
    model: 'tbl_user_boost',
    id: 'boost_id',
    where: (userId) => (userId ? { user_id: userId } : {}),
    include: { user: who },
    view: (r) => ({ id: str(r.boost_id), member: person(r.user), startedAt: r.started_at, endsAt: r.ends_at, live: r.ends_at > new Date() }),
  },
  tickets: {
    label: 'Support tickets',
    permission: 'support.view',
    model: 'tbl_support_ticket',
    id: 'ticket_id',
    where: (userId, _d, f) => ({ ...(userId && { user_id: userId }), ...(f.status && { status: f.status }) }),
    include: { user: who },
    view: (r) => ({ id: str(r.ticket_id), reference: r.ticket_ref, member: person(r.user), category: r.category, subject: r.subject, status: r.status, priority: r.priority, dueAt: r.due_at, createdAt: r.created_date }),
  },
  verifications: {
    label: 'Verifications',
    permission: 'verification.review',
    model: 'tbl_user_verification',
    id: 'verification_id',
    where: (userId, _d, f) => ({ ...(userId && { user_id: userId }), ...(f.status && { status: f.status }) }),
    include: { user: who },
    view: (r) => ({ id: str(r.verification_id), member: person(r.user), method: r.method, status: r.status, submittedAt: r.submitted_at, decidedAt: r.decided_at, reason: r.decision_reason, createdAt: r.created_date }),
  },
  appeals: {
    label: 'Appeals',
    permission: 'appeals.review',
    model: 'tbl_moderation_appeal',
    id: 'appeal_id',
    where: (userId, _d, f) => ({ ...(userId && { user_id: userId }), ...(f.status && { status: f.status }) }),
    include: { user: who, action: { select: { action_type: true } } },
    view: (r) => ({ id: str(r.appeal_id), reference: r.reference_code, member: person(r.user), action: r.action?.action_type ?? null, status: r.status, dueAt: r.due_at, decidedAt: r.decided_at, createdAt: r.created_date }),
  },
  exports: {
    label: 'Data exports',
    permission: 'data_rights.manage',
    model: 'tbl_data_export',
    id: 'export_id',
    where: (userId) => (userId ? { user_id: userId } : {}),
    include: { user: who },
    view: (r) => ({ id: str(r.export_id), member: person(r.user), status: r.status, sizeBytes: r.size_bytes, error: r.error, completedAt: r.completed_at, downloadedAt: r.downloaded_at, expiresAt: r.expires_at, createdAt: r.created_date }),
  },
  otp: {
    label: 'Sign-in codes',
    permission: 'users.view_pii',
    model: 'tbl_otp_request',
    id: 'otp_id',
    global: true,
    // OTP rows are keyed by identifier, not member: filtering by member uses their phone and email.
    where: async (userId) => {
      if (!userId) return {};
      const u = await prisma.tbl_user_master.findUnique({ where: { user_id: userId }, select: { phone_e164: true, email: true } });
      return { identifier: { in: [u?.phone_e164, u?.email].filter(Boolean) } };
    },
    view: (r) => ({
      id: str(r.otp_id),
      channel: r.channel,
      identifier: r.identifier,
      attempts: r.attempts,
      expiresAt: r.expires_at,
      consumedAt: r.consumed_at,
      ip: r.request_ip,
      createdAt: r.created_date,
    }),
  },
  risk: {
    label: 'Risk signals',
    permission: 'moderation.view',
    model: 'tbl_risk_signal',
    id: 'risk_signal_id',
    global: true,
    memberless: true,
    where: () => ({}),
    view: (r) => ({ id: str(r.risk_signal_id), subject: mask(r.subject_hash, 4), type: r.signal_type, metadata: r.metadata, retainUntil: r.retain_until, createdAt: r.created_date }),
  },
};

dataRouter.get('/data/sections', (req, res) => {
  ok(
    res,
    Object.entries(SECTIONS)
      .filter(([, s]) => hasPermission(req, s.permission))
      .map(([key, s]) => ({ key, label: s.label, directional: Boolean(s.directional), memberless: Boolean(s.memberless) })),
  );
});

dataRouter.get('/data/:section', async (req, res) => {
  const s = SECTIONS[req.params.section];
  if (!s) throw notFound('DATA_SECTION_NOT_FOUND', 'No such data section');
  if (!hasPermission(req, s.permission)) throw forbidden();
  const q = parse(
    pageQuery.extend({
      userId: z.string().regex(/^\d{1,19}$/).optional(),
      direction: z.enum(['sent', 'received']).optional(),
      status: z.string().trim().max(40).regex(/^[a-z_]+$/).optional(),
      active: z.enum(['true', 'false']).optional(),
    }),
    req.query,
  );
  const userId = q.userId ? BigInt(q.userId) : null;
  if (userId && s.memberless) throw badRequest('VALIDATION_FAILED', 'This section is not linked to members');
  const base = await s.where(userId, q.direction ?? 'sent', { status: q.status, active: q.active === 'true' });
  let result;
  try {
    result = await paginate(prisma[s.model], { where: base, include: s.include, orderBy: { [s.id]: 'desc' }, skip: q.skip, limit: q.limit });
  } catch (err) {
    // An unknown status value for the section's enum is a bad filter, not a server error.
    if (q.status && err?.name === 'PrismaClientValidationError') throw badRequest('VALIDATION_FAILED', 'Unknown status for this section');
    throw err;
  }
  if (userId && q.skip === 0) {
    await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'user.data_viewed', objectType: 'user', objectId: userId, metadata: { section: req.params.section, direction: q.direction ?? null }, req });
  }
  const pii = hasPermission(req, 'users.view_pii');
  ok(res, { ...result.meta, items: result.rows.map((r) => s.view(r, pii)) });
});

/** Totals for the explorer's overview tiles. */
dataRouter.get('/data-summary', async (req, res) => {
  const keys = Object.keys(SECTIONS).filter((k) => hasPermission(req, SECTIONS[k].permission));
  const counts = await Promise.all(keys.map((k) => prisma[SECTIONS[k].model].count()));
  ok(res, Object.fromEntries(keys.map((k, i) => [k, counts[i]])));
});
