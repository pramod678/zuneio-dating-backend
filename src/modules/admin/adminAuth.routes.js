import { Router } from 'express';
import { z } from 'zod';
import { authenticator } from 'otplib';
import { env, isProd } from '../../config/env.js';
import { prisma } from '../../common/prisma.js';
import { redis } from '../../common/redis.js';
import { ok } from '../../common/response.js';
import { parse } from '../../common/validate.js';
import { badRequest, forbidden, unauthorized } from '../../common/errors.js';
import { decrypt, encrypt, randomToken, sha256 } from '../../common/crypto.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { audit } from '../../common/audit.js';
import { ADMIN_COOKIE, adminSession, mfaSatisfied, requireMfa } from '../../middleware/adminAuth.js';
import { hashPassword, passwordProblem, verifyPassword } from './password.js';
import { verifyProviderToken } from '../auth/auth.social.js';

authenticator.options = { window: 1 };
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
// Unknown emails still pay for one Argon2id verification, so response timing does not reveal accounts.
let dummyHash;
const dummyHashOnce = () => (dummyHash ??= hashPassword('not-a-real-password'));

const cookieOptions = () => ({
  httpOnly: true,
  sameSite: 'strict',
  secure: isProd,
  path: '/',
  maxAge: env.ADMIN_SESSION_MAX_HOURS * 3_600_000,
});

export function adminProfile(admin, session) {
  return {
    adminId: admin.admin_id.toString(),
    email: admin.email,
    fullName: admin.full_name,
    role: { key: admin.role.role_key, name: admin.role.name },
    permissions: admin.role.permissions.map((p) => p.permission_key).sort(),
    mfaEnrolled: admin.mfa_enabled,
    mfaRequired: env.ADMIN_MFA_ENABLED,
    // True when the session may use the console: it passed MFA, or MFA is off.
    mfaVerified: mfaSatisfied(session),
    mustChangePassword: admin.must_change_password,
  };
}

export const adminAuthRouter = Router();

adminAuthRouter.post('/login', async (req, res) => {
  const { email, password } = parse(z.object({ email: z.string().email().max(254), password: z.string().min(1).max(200) }), req.body);
  const perIp = (await getSettings())['admin.login_per_ip_per_15min'];
  await consume(`admin:login:ip:${req.ip}`, perIp, 900, 'ADMIN_LOGIN_RATE_LIMITED', 'Too many sign-in attempts. Try again later.');

  const admin = await prisma.tbl_admin_user.findUnique({ where: { email: email.toLowerCase() } });
  const invalid = unauthorized('ADMIN_INVALID_CREDENTIALS', 'Email or password is incorrect');
  if (!admin || admin.status !== 'active' || admin.is_deleted) {
    await verifyPassword(password, await dummyHashOnce());
    throw invalid;
  }
  if (admin.locked_until && admin.locked_until > new Date()) {
    throw forbidden('ADMIN_LOCKED', 'This account is temporarily locked after failed attempts');
  }
  const check = await verifyPassword(password, admin.password_hash);
  if (!check.ok) {
    const failed = admin.failed_attempts + 1;
    await prisma.tbl_admin_user.update({
      where: { admin_id: admin.admin_id },
      data: failed >= MAX_FAILED ? { failed_attempts: 0, locked_until: new Date(Date.now() + LOCK_MINUTES * 60_000) } : { failed_attempts: failed },
    });
    await audit({ actorType: 'admin', actorId: admin.admin_id, action: 'admin.login_failed', req });
    throw invalid;
  }

  // Legacy bcrypt (or weaker Argon2) hashes are upgraded transparently on a correct password.
  await startSession(req, res, admin, { method: 'password', ...(check.needsRehash ? { password_hash: await hashPassword(password) } : {}) });
});

/**
 * "Continue with Google" for staff: the browser gets a Google ID token (NEXT_PUBLIC_GOOGLE_CLIENT_ID)
 * and the API checks it against Google's keys and GOOGLE_CLIENT_IDS. It signs in only an existing,
 * active staff account with the same verified email: it never creates staff, and two-step
 * verification still follows when ADMIN_MFA_ENABLED=true.
 */
adminAuthRouter.post('/login/google', async (req, res) => {
  const { credential } = parse(z.object({ credential: z.string().min(20).max(8192) }), req.body);
  const perIp = (await getSettings())['admin.login_per_ip_per_15min'];
  await consume(`admin:login:ip:${req.ip}`, perIp, 900, 'ADMIN_LOGIN_RATE_LIMITED', 'Too many sign-in attempts. Try again later.');

  const email = await verifyProviderToken('google', credential);
  const admin = await prisma.tbl_admin_user.findUnique({ where: { email } });
  if (!admin || admin.status !== 'active' || admin.is_deleted) {
    throw unauthorized('ADMIN_GOOGLE_NOT_STAFF', 'This Google account is not a staff account. Use your work email, or ask an administrator to add you.');
  }
  if (admin.locked_until && admin.locked_until > new Date()) {
    throw forbidden('ADMIN_LOCKED', 'This account is temporarily locked after failed attempts');
  }
  await startSession(req, res, admin, { method: 'google' });
});

/** Opens a console session after a successful sign-in (password or Google) and says where to go next. */
async function startSession(req, res, admin, { method, ...extraData }) {
  const token = randomToken(32);
  await prisma.$transaction([
    prisma.tbl_admin_user.update({
      where: { admin_id: admin.admin_id },
      data: {
        failed_attempts: 0,
        locked_until: null,
        // With MFA off the sign-in is complete here; otherwise it is recorded after the code.
        ...(env.ADMIN_MFA_ENABLED ? {} : { last_login_at: new Date() }),
        ...extraData,
      },
    }),
    prisma.tbl_admin_session.create({
      data: {
        admin_id: admin.admin_id,
        token_hash: sha256(token),
        ip_address: req.ip,
        user_agent: req.get('user-agent')?.slice(0, 300),
        expires_at: new Date(Date.now() + env.ADMIN_SESSION_MAX_HOURS * 3_600_000),
      },
    }),
  ]);
  res.cookie(ADMIN_COOKIE, token, cookieOptions());
  if (!env.ADMIN_MFA_ENABLED) await audit({ actorType: 'admin', actorId: admin.admin_id, action: 'admin.sign_in', metadata: { mfa: 'off', method }, req });
  else if (method === 'google') await audit({ actorType: 'admin', actorId: admin.admin_id, action: 'admin.google_verified', req });
  const next = env.ADMIN_MFA_ENABLED ? (admin.mfa_enabled ? 'mfa_verify' : 'mfa_setup') : admin.must_change_password ? 'password' : 'console';
  ok(res, { mfaRequired: env.ADMIN_MFA_ENABLED, mfaEnrolled: admin.mfa_enabled, mustChangePassword: admin.must_change_password, next });
}

// Everything below needs a (possibly not yet MFA-verified) session.
adminAuthRouter.use(adminSession);

/** MFA steps exist only while ADMIN_MFA_ENABLED=true. */
function mfaOn(req, res, next) {
  if (!env.ADMIN_MFA_ENABLED) throw badRequest('ADMIN_MFA_DISABLED', 'Two-step verification is switched off');
  next();
}

/** Mandatory MFA enrolment at first sign-in (SRS §4). The secret is shown exactly once. */
adminAuthRouter.post('/mfa/setup', mfaOn, async (req, res) => {
  if (req.admin.mfa_enabled) throw badRequest('ADMIN_MFA_ALREADY_ENROLLED', 'MFA is already set up');
  const secret = authenticator.generateSecret();
  await prisma.tbl_admin_user.update({ where: { admin_id: req.admin.admin_id }, data: { mfa_secret_enc: encrypt(secret) } });
  ok(res, { secret, otpauthUrl: authenticator.keyuri(req.admin.email, 'Zuneio Admin', secret) });
});

async function checkTotp(admin, code) {
  if (!admin.mfa_secret_enc) throw badRequest('ADMIN_MFA_NOT_SETUP', 'Set up MFA first');
  const valid = authenticator.check(code, decrypt(admin.mfa_secret_enc));
  // Reject replay of a code that was already accepted.
  const fresh = valid && (await redis.set(`mfa:used:${admin.admin_id}:${code}`, '1', 'EX', 120, 'NX')) === 'OK';
  if (!fresh) throw unauthorized('ADMIN_MFA_INVALID', 'That code is not valid');
}

adminAuthRouter.post('/mfa/enable', mfaOn, async (req, res) => {
  const { code } = parse(z.object({ code: z.string().regex(/^\d{6}$/) }), req.body);
  if (req.admin.mfa_enabled) throw badRequest('ADMIN_MFA_ALREADY_ENROLLED', 'MFA is already set up');
  await consume(`admin:mfa:${req.admin.admin_id}`, 10, 900, 'ADMIN_MFA_RATE_LIMITED', 'Too many attempts');
  await checkTotp(req.admin, code);
  await prisma.$transaction([
    prisma.tbl_admin_user.update({ where: { admin_id: req.admin.admin_id }, data: { mfa_enabled: true, last_login_at: new Date() } }),
    prisma.tbl_admin_session.update({ where: { admin_session_id: req.adminSession.admin_session_id }, data: { mfa_verified: true } }),
  ]);
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'admin.mfa_enrolled', req });
  ok(res, { mfaVerified: true });
});

adminAuthRouter.post('/mfa/verify', mfaOn, async (req, res) => {
  const { code } = parse(z.object({ code: z.string().regex(/^\d{6}$/) }), req.body);
  if (!req.admin.mfa_enabled) throw badRequest('ADMIN_MFA_NOT_SETUP', 'Set up MFA first');
  await consume(`admin:mfa:${req.admin.admin_id}`, 10, 900, 'ADMIN_MFA_RATE_LIMITED', 'Too many attempts');
  await checkTotp(req.admin, code);
  await prisma.$transaction([
    prisma.tbl_admin_session.update({ where: { admin_session_id: req.adminSession.admin_session_id }, data: { mfa_verified: true } }),
    prisma.tbl_admin_user.update({ where: { admin_id: req.admin.admin_id }, data: { last_login_at: new Date() } }),
  ]);
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'admin.sign_in', req });
  ok(res, { mfaVerified: true });
});

/** Sets a new password (required after an account is created or reset by someone else). Other sessions end. */
adminAuthRouter.post('/password', requireMfa, async (req, res) => {
  const { currentPassword, newPassword } = parse(z.object({ currentPassword: z.string().min(1).max(200), newPassword: z.string().max(200) }), req.body);
  await consume(`admin:password:${req.admin.admin_id}`, 5, 900, 'ADMIN_PASSWORD_RATE_LIMITED', 'Too many attempts. Try again later.');
  if (!(await verifyPassword(currentPassword, req.admin.password_hash)).ok) {
    await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'admin.password_change_failed', req });
    throw badRequest('ADMIN_CURRENT_PASSWORD_INVALID', 'Your current password is incorrect');
  }
  const problem = passwordProblem(newPassword, req.admin.email);
  if (problem) throw badRequest('ADMIN_WEAK_PASSWORD', problem);
  if ((await verifyPassword(newPassword, req.admin.password_hash)).ok) throw badRequest('ADMIN_PASSWORD_REUSED', 'Choose a password you have not used here');

  await prisma.$transaction([
    prisma.tbl_admin_user.update({
      where: { admin_id: req.admin.admin_id },
      data: { password_hash: await hashPassword(newPassword), must_change_password: false, password_changed_at: new Date() },
    }),
    prisma.tbl_admin_session.updateMany({
      where: { admin_id: req.admin.admin_id, revoked_at: null, admin_session_id: { not: req.adminSession.admin_session_id } },
      data: { revoked_at: new Date() },
    }),
  ]);
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'admin.password_changed', req });
  ok(res, { changed: true });
});

adminAuthRouter.post('/logout', async (req, res) => {
  await prisma.tbl_admin_session.update({ where: { admin_session_id: req.adminSession.admin_session_id }, data: { revoked_at: new Date() } });
  res.clearCookie(ADMIN_COOKIE, { ...cookieOptions(), maxAge: undefined });
  ok(res, { loggedOut: true });
});

adminAuthRouter.get('/me', async (req, res) => {
  ok(res, adminProfile(req.admin, req.adminSession));
});
