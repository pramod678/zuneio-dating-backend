import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { idParam, parse } from '../../../common/validate.js';
import { notFound } from '../../../common/errors.js';
import { audit } from '../../../common/audit.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { CREDIT_TYPES, requireCreditType } from '../../billing/billing.service.js';
import { revokeSession } from '../../auth/auth.service.js';
import { notify } from '../../notifications/notifications.service.js';

/**
 * Account-care actions on a member, outside the enforcement ladder: signing devices out,
 * removing push devices, sending an account notice, and granting or revoking credits.
 * Each one needs a reason and is written to the audit log.
 */
export const memberActionsRouter = Router();

const reasonBody = z.object({ reason: z.string().trim().min(3).max(500) });
const log = (req, action, objectType, objectId, metadata) => audit({ actorType: 'admin', actorId: req.admin.admin_id, action, objectType, objectId, metadata, req });

async function memberOr404(id) {
  const u = await prisma.tbl_user_master.findUnique({ where: { user_id: id }, select: { user_id: true } });
  if (!u) throw notFound();
  return u;
}

memberActionsRouter.post('/users/:id/sessions/:sessionId/revoke', requirePermission('users.manage'), async (req, res) => {
  const userId = parse(idParam, req.params.id);
  const sessionId = parse(idParam, req.params.sessionId);
  const { reason } = parse(reasonBody, req.body);
  const revoked = await revokeSession(userId, sessionId, 'admin_revoked');
  if (!revoked) throw notFound('SESSION_NOT_FOUND', 'This session is already signed out');
  await log(req, 'user.session_revoked', 'user', userId, { sessionId: sessionId.toString(), reason });
  ok(res, { revoked: 1 });
});

memberActionsRouter.post('/users/:id/sessions/revoke-all', requirePermission('users.manage'), async (req, res) => {
  const userId = parse(idParam, req.params.id);
  const { reason } = parse(reasonBody, req.body);
  await memberOr404(userId);
  const live = await prisma.tbl_user_session.findMany({ where: { user_id: userId, revoked_at: null }, select: { session_id: true } });
  let revoked = 0;
  for (const s of live) if (await revokeSession(userId, s.session_id, 'admin_revoked')) revoked++;
  await log(req, 'user.sessions_revoked_all', 'user', userId, { count: revoked, reason });
  ok(res, { revoked });
});

memberActionsRouter.delete('/users/:id/devices/:deviceId', requirePermission('users.manage'), async (req, res) => {
  const userId = parse(idParam, req.params.id);
  const deviceId = parse(idParam, req.params.deviceId);
  const { count } = await prisma.tbl_device_token.deleteMany({ where: { device_token_id: deviceId, user_id: userId } });
  if (!count) throw notFound('DEVICE_NOT_FOUND', 'No such device');
  await log(req, 'user.device_removed', 'user', userId, { deviceTokenId: deviceId.toString() });
  ok(res, { removed: true });
});

memberActionsRouter.post('/users/:id/notify', requirePermission('users.manage'), async (req, res) => {
  const userId = parse(idParam, req.params.id);
  const { title, body } = parse(z.object({ title: z.string().trim().min(3).max(80), body: z.string().trim().min(3).max(500) }), req.body);
  await memberOr404(userId);
  const n = await notify(userId, { category: 'account', title, body });
  await log(req, 'user.notice_sent', 'user', userId, { notificationId: n.notification_id.toString(), title });
  ok(res, { notificationId: n.notification_id.toString() }, 201);
});

memberActionsRouter.post('/users/:id/credits', requirePermission('billing.manage'), async (req, res) => {
  const userId = parse(idParam, req.params.id);
  const b = parse(
    z.object({
      type: z.enum(CREDIT_TYPES),
      quantity: z.number().int().min(1).max(100),
      validDays: z.number().int().min(1).max(365).default(30),
      reason: z.string().trim().min(3).max(500),
    }),
    req.body,
  );
  await memberOr404(userId);
  await requireCreditType(b.type);
  const c = await prisma.tbl_user_credit.create({
    data: { user_id: userId, credit_type: b.type, quantity: b.quantity, remaining: b.quantity, source: 'admin_grant', expires_at: new Date(Date.now() + b.validDays * 86_400_000) },
  });
  await log(req, 'billing.credits_granted', 'user', userId, { creditId: c.credit_id.toString(), type: b.type, quantity: b.quantity, validDays: b.validDays, reason: b.reason });
  ok(res, { creditId: c.credit_id.toString() }, 201);
});

memberActionsRouter.post('/users/:id/credits/:creditId/revoke', requirePermission('billing.manage'), async (req, res) => {
  const userId = parse(idParam, req.params.id);
  const creditId = parse(idParam, req.params.creditId);
  const { reason } = parse(reasonBody, req.body);
  const { count } = await prisma.tbl_user_credit.updateMany({ where: { credit_id: creditId, user_id: userId, revoked_at: null }, data: { revoked_at: new Date(), remaining: 0 } });
  if (!count) throw notFound('CREDIT_NOT_FOUND', 'This credit is already revoked');
  await log(req, 'billing.credits_revoked', 'user', userId, { creditId: creditId.toString(), reason });
  ok(res, { revoked: true });
});
