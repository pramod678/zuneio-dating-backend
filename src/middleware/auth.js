import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { prisma } from '../common/prisma.js';
import { forbidden, unauthorized } from '../common/errors.js';

const ACTIVITY_WRITE_INTERVAL_MS = 5 * 60 * 1000;

/** Effective restriction derived from enforcement-backed timestamps on the user row. */
export function restrictionOf(user, now = new Date()) {
  if (user.banned_at) return 'banned';
  if (user.suspended_until && user.suspended_until > now) return 'suspended';
  if (user.restricted_until && user.restricted_until > now) return 'restricted';
  return null;
}

/**
 * Verifies a member access token AND that its session is still live, so session
 * revocation and logout take effect immediately (FR-AUTH-06). Shared by HTTP and realtime.
 */
export async function verifyMemberToken(token) {
  if (!token) throw unauthorized();

  let claims;
  try {
    claims = jwt.verify(token, env.JWT_ACCESS_SECRET, { audience: 'member' });
  } catch (err) {
    throw unauthorized(err.name === 'TokenExpiredError' ? 'AUTH_TOKEN_EXPIRED' : 'AUTH_TOKEN_INVALID', 'Please sign in again');
  }

  const session = await prisma.tbl_user_session.findUnique({
    where: { session_id: BigInt(claims.sid) },
    include: { user: true },
  });
  if (!session || session.revoked_at || session.expires_at < new Date() || session.user_id !== BigInt(claims.sub)) {
    throw unauthorized('AUTH_SESSION_REVOKED', 'Please sign in again');
  }
  const { user } = session;
  if (user.is_deleted || user.account_status === 'deleted') throw unauthorized('AUTH_SESSION_REVOKED', 'Please sign in again');
  return { claims, session, user };
}

export async function authenticate(req, res, next) {
  const header = req.get('authorization') ?? '';
  const { session, user } = await verifyMemberToken(header.startsWith('Bearer ') ? header.slice(7) : null);

  req.user = user;
  req.sessionId = session.session_id;
  req.restriction = restrictionOf(user);

  const now = Date.now();
  if (!user.last_active_at || now - user.last_active_at.getTime() > ACTIVITY_WRITE_INTERVAL_MS) {
    await prisma.tbl_user_master.update({ where: { user_id: user.user_id }, data: { last_active_at: new Date(now) } });
    await prisma.tbl_user_session.update({ where: { session_id: session.session_id }, data: { last_activity_at: new Date(now) } });
  }
  next();
}

/**
 * Blocks suspended and banned accounts. They keep access only to safety status,
 * appeals, data rights and logout, which are mounted before this guard.
 */
export function notSuspended(req, res, next) {
  if (req.restriction === 'banned' || req.restriction === 'suspended') {
    throw forbidden('ACCOUNT_SUSPENDED', 'Your account is currently suspended. See Safety status for details.');
  }
  next();
}

/** Discovery, likes and matches need a fully onboarded, unrestricted account. */
export function requireActiveMember(req, res, next) {
  notSuspended(req, res, () => {});
  if (req.restriction === 'restricted') {
    throw forbidden('ACCOUNT_RESTRICTED', 'Your account is temporarily restricted. See Safety status for details.');
  }
  if (req.user.account_status === 'deactivated') {
    throw forbidden('ACCOUNT_DEACTIVATED', 'Your account is deactivated. Reactivate it to use Zuneio again.');
  }
  if (req.user.account_status === 'deletion_pending') {
    throw forbidden('ACCOUNT_DELETION_PENDING', 'Your account is scheduled for deletion. Cancel the deletion to use Zuneio again.');
  }
  if (req.user.account_status !== 'active') {
    throw forbidden('PROFILE_INCOMPLETE', 'Finish setting up your profile first');
  }
  next();
}
