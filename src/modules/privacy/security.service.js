import { prisma } from '../../common/prisma.js';
import { audit } from '../../common/audit.js';
import { disconnectSession } from '../../realtime/socket.js';
import { maskIdentifier } from '../account/account.service.js';
import { listSessions } from '../auth/auth.service.js';

/** What a member needs to judge their own account: audit entries about them, in plain terms. No addresses. */
const EVENTS = {
  'auth.sign_in': 'sign_in',
  'auth.refresh_reuse_detected': 'signed_out_everywhere',
  'user.sessions_ended': 'signed_out_others',
  'user.identifier_changed': 'identifier_changed',
  'user.export_requested': 'data_requested',
  'user.export_downloaded': 'data_downloaded',
  'user.deactivated': 'deactivated',
  'user.reactivated': 'reactivated',
  'user.deletion_requested': 'deletion_requested',
  'user.deletion_cancelled': 'deletion_cancelled',
};
const KEEP_DAYS = 90;

async function recentEvents(userId, now) {
  const since = { gte: new Date(now.getTime() - KEEP_DAYS * 86_400_000) };
  const rows = await prisma.tbl_audit_log.findMany({
    where: {
      action: { in: Object.keys(EVENTS) },
      created_date: since,
      OR: [
        { actor_type: 'user', actor_id: userId },
        { actor_type: 'system', object_type: 'user', object_id: userId.toString() },
      ],
    },
    orderBy: { audit_id: 'desc' },
    take: 20,
    select: { action: true, metadata: true, created_date: true },
  });
  // Only how they signed in or which kind of contact changed; the rest of an entry is for staff.
  return rows.map((r) => ({ type: EVENTS[r.action], detail: r.metadata?.method ?? r.metadata?.channel ?? null, newDevice: r.metadata?.newDevice === true, at: r.created_date }));
}

export async function securityOverview(user, sessionId, now = new Date()) {
  const [devices, events] = await Promise.all([listSessions(user.user_id, sessionId), recentEvents(user.user_id, now)]);
  return {
    phone: maskIdentifier('phone', user.phone_e164),
    email: maskIdentifier('email', user.email),
    photoVerified: Boolean(user.photo_verified_at),
    devices,
    events,
  };
}

/** Signs out every device except this one, and stops notifications going to them. */
export async function endOtherSessions(user, sessionId) {
  const others = await prisma.tbl_user_session.findMany({ where: { user_id: user.user_id, revoked_at: null, session_id: { not: sessionId } }, select: { session_id: true, device_id: true } });
  if (!others.length) return { ended: 0 };
  const mine = await prisma.tbl_user_session.findUnique({ where: { session_id: sessionId }, select: { device_id: true } });
  const { count } = await prisma.tbl_user_session.updateMany({ where: { session_id: { in: others.map((o) => o.session_id) }, revoked_at: null }, data: { revoked_at: new Date(), revoked_reason: 'remote_sign_out' } });
  for (const o of others) disconnectSession(o.session_id);
  const devices = [...new Set(others.map((o) => o.device_id))].filter((d) => d && d !== mine?.device_id);
  if (devices.length) await prisma.tbl_device_token.deleteMany({ where: { user_id: user.user_id, device_id: { in: devices } } });
  await audit({ actorType: 'user', actorId: user.user_id, action: 'user.sessions_ended', metadata: { count } });
  return { ended: count };
}
