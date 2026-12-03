import { env } from '../config/env.js';
import { prisma } from '../common/prisma.js';
import { sha256 } from '../common/crypto.js';
import { forbidden, unauthorized } from '../common/errors.js';
import { audit } from '../common/audit.js';

export const ADMIN_COOKIE = 'zn_admin';
const allowlist = env.ADMIN_IP_ALLOWLIST.split(',').map((s) => s.trim()).filter(Boolean);

/** Optional IP allow-list for privileged access (SRS §4). */
export function adminIpGuard(req, res, next) {
  if (allowlist.length && !allowlist.includes(req.ip)) throw forbidden('ADMIN_IP_NOT_ALLOWED', 'Access denied from this network');
  next();
}

/**
 * Cookie sessions are SameSite=Strict; as defence in depth every state-changing request
 * must also carry a custom header that cross-site forms cannot set.
 */
export function adminCsrfGuard(req, res, next) {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('x-requested-with') !== 'zuneio-admin') {
    throw forbidden('CSRF_CHECK_FAILED', 'Missing request header');
  }
  next();
}

/** Loads the admin session; enforces idle timeout and absolute lifetime. */
export async function adminSession(req, res, next) {
  const token = req.cookies?.[ADMIN_COOKIE];
  if (!token) throw unauthorized('ADMIN_UNAUTHORIZED', 'Please sign in');

  const session = await prisma.tbl_admin_session.findUnique({
    where: { token_hash: sha256(token) },
    include: { admin: { include: { role: { include: { permissions: true } } } } },
  });
  const now = new Date();
  const idleLimit = new Date(now.getTime() - env.ADMIN_SESSION_IDLE_MINUTES * 60_000);
  if (!session || session.revoked_at || session.expires_at < now || session.last_activity_at < idleLimit) {
    throw unauthorized('ADMIN_SESSION_EXPIRED', 'Your session has expired. Please sign in again.');
  }
  if (session.admin.status !== 'active' || session.admin.is_deleted) throw unauthorized('ADMIN_UNAUTHORIZED', 'Please sign in');

  await prisma.tbl_admin_session.update({ where: { admin_session_id: session.admin_session_id }, data: { last_activity_at: now } });

  req.adminSession = session;
  req.admin = session.admin;
  req.permissions = new Set(session.admin.role.is_activated ? session.admin.role.permissions.map((p) => p.permission_key) : []);
  next();
}

/** Whether this session may use the console: it passed MFA, or MFA is switched off (ADMIN_MFA_ENABLED=false). */
export const mfaSatisfied = (session) => !env.ADMIN_MFA_ENABLED || session.mfa_verified;

/** With ADMIN_MFA_ENABLED=true, MFA is mandatory for every staff account before any console access (SRS §2, §4). */
export function requireMfa(req, res, next) {
  if (!mfaSatisfied(req.adminSession)) throw forbidden('ADMIN_MFA_REQUIRED', 'Multi-factor authentication is required');
  next();
}

/** Accounts created or reset by another administrator must set their own password first. */
export function requireCurrentPassword(req, res, next) {
  if (req.admin.must_change_password) throw forbidden('ADMIN_PASSWORD_CHANGE_REQUIRED', 'Set a new password to continue');
  next();
}

/** Per-action permission check; denials are audit-logged (QA scenario "Moderator permission"). */
export const requirePermission = (...keys) =>
  async function permissionGuard(req, res, next) {
    if (keys.every((k) => req.permissions.has(k))) return next();
    await audit({
      actorType: 'admin',
      actorId: req.admin.admin_id,
      action: 'permission.denied',
      objectType: 'endpoint',
      objectId: `${req.method} ${req.baseUrl}${req.route?.path ?? ''}`,
      metadata: { required: keys },
      req,
    });
    throw forbidden('ADMIN_FORBIDDEN', 'You do not have permission to do this');
  };

export const hasPermission = (req, key) => req.permissions.has(key);
