import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { idParam, pageQuery, paginate, parse } from '../../../common/validate.js';
import { badRequest, notFound } from '../../../common/errors.js';
import { audit } from '../../../common/audit.js';
import { hasPermission, requirePermission } from '../../../middleware/adminAuth.js';
import { restrictionOf } from '../../../middleware/auth.js';
import { storage } from '../../../providers/index.js';
import { ageFromDob } from '../../profiles/profile.helpers.js';
import { vouchesForStaff } from '../../vouches/vouches.service.js';
import { publicLifestyle } from '../../masters/lookups.service.js';
import { decideBan, issueEnforcement, revokeEnforcement } from '../enforcement.service.js';
import { enforcementBody, enforcementView, mask } from '../admin.shared.js';

/** Member search, member detail and the enforcement ladder with four-eyes approvals. */
export const membersRouter = Router();

membersRouter.get('/users', requirePermission('users.view'), async (req, res) => {
  const { skip, limit, q, status, activeWithinHours, joinedWithinDays } = parse(
    pageQuery.extend({
      q: z.string().trim().max(254).optional(),
      status: z.enum(['onboarding', 'active', 'deactivated', 'deletion_pending', 'deleted', 'banned', 'restricted']).optional(),
      // Dashboard links: members active in the last N hours, or who joined in the last N days.
      activeWithinHours: z.coerce.number().int().min(1).max(8760).optional(),
      joinedWithinDays: z.coerce.number().int().min(1).max(3650).optional(),
    }),
    req.query,
  );
  const where = { AND: [] };
  // Search only by internal ID or approved identifiers (SRS §4) – no free-text profile search.
  if (q) {
    if (/^\d{1,19}$/.test(q)) where.AND.push({ OR: [{ user_id: BigInt(q) }, { phone_e164: { endsWith: q } }] });
    else if (q.includes('@')) where.AND.push({ email: q.toLowerCase() });
    else if (/^\+\d{6,15}$/.test(q)) where.AND.push({ phone_e164: q });
    else throw badRequest('VALIDATION_FAILED', 'Search by user ID, full phone number or full email address');
  }
  if (status === 'banned') where.AND.push({ banned_at: { not: null } });
  else if (status === 'restricted') where.AND.push({ OR: [{ restricted_until: { gt: new Date() } }, { suspended_until: { gt: new Date() } }] });
  else if (status) where.AND.push({ account_status: status });
  if (activeWithinHours) where.AND.push({ last_active_at: { gte: new Date(Date.now() - activeWithinHours * 3_600_000) } });
  if (joinedWithinDays) where.AND.push({ created_date: { gte: new Date(Date.now() - joinedWithinDays * 86_400_000) } });

  const { rows, meta } = await paginate(prisma.tbl_user_master, {
    where,
    include: { profile: { select: { display_name: true, date_of_birth: true, gender: true } } },
    orderBy: { user_id: 'desc' },
    skip,
    limit,
  });
  const pii = hasPermission(req, 'users.view_pii');
  ok(res, {
    ...meta,
    items: rows.map((u) => ({
      userId: u.user_id.toString(),
      displayName: u.profile?.display_name ?? null,
      age: u.profile ? ageFromDob(u.profile.date_of_birth) : null,
      gender: u.profile?.gender ?? null,
      phone: pii ? u.phone_e164 : mask(u.phone_e164),
      email: pii ? u.email : mask(u.email),
      accountStatus: u.account_status,
      restriction: restrictionOf(u),
      discoveryEligible: u.discovery_eligible,
      createdAt: u.created_date,
      lastActiveAt: u.last_active_at,
    })),
  });
});

membersRouter.get('/users/:id', requirePermission('users.view'), async (req, res) => {
  const id = parse(idParam, req.params.id);
  const u = await prisma.tbl_user_master.findUnique({
    where: { user_id: id },
    include: {
      profile: true,
      preference: true,
      interests: { include: { interest: true } },
      lookups: { include: { lookup: true } },
      prompt_answers: { include: { prompt: true } },
      media: { where: { is_deleted: false }, orderBy: { display_order: 'asc' } },
      visibility: true,
      deletion_requests: { orderBy: { request_id: 'desc' }, take: 1 },
      _count: { select: { reports_made: true, reports_received: true, blocks_received: true, likes_sent: true } },
    },
  });
  if (!u) throw notFound();
  const pii = hasPermission(req, 'users.view_pii');
  // Sensitive views are logged (SRS §4).
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'user.viewed', objectType: 'user', objectId: id, metadata: { pii }, req });

  ok(res, {
    userId: u.user_id.toString(),
    phone: pii ? u.phone_e164 : mask(u.phone_e164),
    email: pii ? u.email : mask(u.email),
    accountStatus: u.account_status,
    ageAssurance: u.age_assurance_status,
    restriction: restrictionOf(u),
    restrictedUntil: u.restricted_until,
    suspendedUntil: u.suspended_until,
    bannedAt: u.banned_at,
    discoveryEligible: u.discovery_eligible,
    createdAt: u.created_date,
    lastActiveAt: u.last_active_at,
    profile: u.profile && {
      displayName: u.profile.display_name,
      age: ageFromDob(u.profile.date_of_birth),
      gender: u.profile.gender,
      pronouns: u.profile.pronouns,
      bio: u.profile.bio,
      education: u.profile.education,
      profession: u.profile.profession,
      discoveryPaused: u.profile.discovery_paused,
    },
    intent: u.preference?.intent ?? null,
    interests: u.interests.map((i) => i.interest.name),
    lifestyle: publicLifestyle(u.lookups),
    prompts: u.prompt_answers.map((a) => ({ promptId: a.prompt_id.toString(), prompt: a.prompt.prompt_text, answer: a.answer_text, status: a.moderation_status })),
    vouches: await vouchesForStaff(id),
    media: u.media.map((m) => ({
      id: m.media_id.toString(),
      status: m.moderation_status,
      rejectionReason: m.rejection_reason,
      url: m.public_key ? storage.createDownloadUrl(m.public_key, 900) : null,
    })),
    counts: {
      reportsMade: u._count.reports_made,
      reportsReceived: u._count.reports_received,
      blockedBy: u._count.blocks_received,
      likesSent: u._count.likes_sent,
    },
    hiddenFields: u.visibility?.hidden_fields ?? [],
    photoVerifiedAt: u.photo_verified_at,
    deletion: u.deletion_requests[0]
      ? {
          requestId: u.deletion_requests[0].request_id.toString(),
          status: u.deletion_requests[0].status,
          dueAt: u.deletion_requests[0].due_at,
          legalHold: u.deletion_requests[0].legal_hold,
          completedAt: u.deletion_requests[0].completed_at,
        }
      : null,
    openSupportRequests: await prisma.tbl_support_ticket.count({ where: { user_id: id, status: { in: ['open', 'in_progress', 'waiting_on_member'] } } }),
  });
});


membersRouter.post('/users/:id/enforcement', async (req, res) => {
  const userId = parse(idParam, req.params.id);
  const b = parse(enforcementBody, req.body);
  const action = await issueEnforcement({ admin: req.admin, permissions: req.permissions, userId, ...b, req });
  ok(res, enforcementView(action), 201);
});

// Enforcement approvals

membersRouter.get('/enforcement/pending', requirePermission('enforcement.ban.approve'), async (req, res) => {
  const { skip, limit } = parse(pageQuery, req.query);
  const { rows, meta } = await paginate(prisma.tbl_enforcement_action, {
    where: { approval_status: 'pending_approval' },
    include: { user: { include: { profile: { select: { display_name: true } } } } },
    orderBy: { action_id: 'asc' },
    skip,
    limit,
  });
  ok(res, { ...meta, items: rows.map((a) => ({ ...enforcementView(a), displayName: a.user.profile?.display_name ?? null, requestedByMe: a.issued_by === req.admin.admin_id })) });
});

membersRouter.post('/enforcement/:id/decision', requirePermission('enforcement.ban.approve'), async (req, res) => {
  const actionId = parse(idParam, req.params.id);
  const { approve, notes } = parse(z.object({ approve: z.boolean(), notes: z.string().max(1000).optional() }), req.body);
  ok(res, enforcementView(await decideBan({ admin: req.admin, actionId, approve, notes, req })));
});

membersRouter.post('/enforcement/:id/revoke', requirePermission('enforcement.revoke'), async (req, res) => {
  const actionId = parse(idParam, req.params.id);
  const { reason } = parse(z.object({ reason: z.string().min(3).max(500) }), req.body);
  await revokeEnforcement({ admin: req.admin, actionId, reason, req });
  ok(res, { revoked: true });
});
