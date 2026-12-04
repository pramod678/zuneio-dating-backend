import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { idParam, pageQuery, paginate, parse } from '../../../common/validate.js';
import { notFound } from '../../../common/errors.js';
import { audit } from '../../../common/audit.js';
import { storage } from '../../../providers/index.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { decide, FACE_SCAN, POSES, REJECTION_REASONS, requireReverification, revokeBadge } from '../../verification/verification.service.js';

/**
 * Verification queue (SRS §4): the selfie next to the member's approved photos and the pose asked
 * for. Viewing a selfie is audited; image links last five minutes; selfies are gone once decided.
 */
export const verificationAdminRouter = Router();
const canReview = requirePermission('verification.review');
const SELFIE_TTL = 300;

/** What the automatic face match found (VERIFICATION_PROVIDER=local keeps it in provider_ref as JSON). */
function autoCheckOf(v) {
  if (v.provider !== 'local' || !v.provider_ref) return null;
  try {
    const check = JSON.parse(v.provider_ref);
    delete check.template; // the face template stays on the server
    return check;
  } catch {
    return null;
  }
}

function caseSummary(v) {
  return {
    verificationId: v.verification_id.toString(),
    userId: v.user_id.toString(),
    memberName: v.user?.profile?.display_name ?? null,
    status: v.status,
    pose: v.pose_code === FACE_SCAN.code ? FACE_SCAN : (POSES.find((p) => p.code === v.pose_code) ?? { code: v.pose_code, label: v.pose_code }),
    provider: v.provider,
    autoCheck: autoCheckOf(v),
    submittedAt: v.submitted_at,
    decidedAt: v.decided_at,
    decidedBy: v.reviewer?.full_name ?? null,
    reason: v.decision_reason,
    evidenceDeleted: Boolean(v.evidence_deleted_at),
  };
}

verificationAdminRouter.get('/verification/meta', canReview, (req, res) => {
  ok(res, { reasons: Object.entries(REJECTION_REASONS).map(([code, memberMessage]) => ({ code, memberMessage })), poses: [...POSES, FACE_SCAN] });
});

verificationAdminRouter.get('/verification/cases', canReview, async (req, res) => {
  const q = parse(pageQuery.extend({ status: z.enum(['pending', 'approved', 'rejected', 'revoked']).default('pending') }), req.query);
  const pending = q.status === 'pending';
  const { rows, meta } = await paginate(prisma.tbl_user_verification, {
    where: { status: q.status },
    include: { user: { include: { profile: true } }, reviewer: true },
    // Oldest first while waiting, so nobody is left behind; newest first for history.
    orderBy: { verification_id: pending ? 'asc' : 'desc' },
    skip: q.skip,
    limit: q.limit,
  });
  const waiting = await prisma.tbl_user_verification.count({ where: { status: 'pending' } });
  ok(res, { ...meta, items: rows.map(caseSummary), waiting });
});

verificationAdminRouter.get('/verification/cases/:id', canReview, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const v = await prisma.tbl_user_verification.findUnique({
    where: { verification_id: id },
    include: { user: { include: { profile: true, media: { where: { is_deleted: false, moderation_status: { in: ['approved', 'pending_review'] } }, orderBy: { display_order: 'asc' } } } }, reviewer: true },
  });
  if (!v) throw notFound();
  const selfieUrl = v.selfie_key && v.status === 'pending' ? storage.createDownloadUrl(v.selfie_key, SELFIE_TTL) : null;
  if (selfieUrl) {
    await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'verification.selfie_viewed', objectType: 'verification', objectId: id, req });
  }
  // A live face scan also has the two turned frames (stored next to the selfie).
  const base = v.selfie_key?.replace(/\.jpg$/, '');
  const turnUrls = selfieUrl && v.method === 'face_scan' ? ['turn1', 'turn2'].map((f) => storage.createDownloadUrl(`${base}-${f}.jpg`, SELFIE_TTL)) : [];
  ok(res, {
    ...caseSummary(v),
    selfieUrl,
    turnUrls,
    photos: v.user.media.filter((m) => m.public_key).map((m) => ({ id: m.media_id.toString(), url: storage.createDownloadUrl(m.public_key, SELFIE_TTL), approved: m.moderation_status === 'approved' })),
    memberVerifiedAt: v.user.photo_verified_at,
    previousAttempts: await prisma.tbl_user_verification.count({ where: { user_id: v.user_id, verification_id: { lt: id }, status: { in: ['approved', 'rejected', 'revoked'] } } }),
  });
});

verificationAdminRouter.post('/verification/cases/:id/decision', canReview, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const b = parse(z.object({ decision: z.enum(['approve', 'reject']), reason: z.string().optional() }), req.body);
  await decide(req.admin, id, b, req);
  ok(res, { decided: true });
});

/** "Ask everyone to verify again": removes every badge and asks each member to take the face scan. */
verificationAdminRouter.post('/verification/reverify-all', canReview, requirePermission('config.manage'), async (req, res) => {
  ok(res, await requireReverification(req.admin, req));
});

verificationAdminRouter.post('/verification/members/:userId/revoke', canReview, async (req, res) => {
  const userId = parse(idParam, req.params.userId);
  const { reason } = parse(z.object({ reason: z.string().trim().min(10).max(500) }), req.body);
  await revokeBadge(req.admin, userId, reason, req);
  ok(res, { revoked: true });
});
