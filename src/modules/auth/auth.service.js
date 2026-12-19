import jwt from 'jsonwebtoken';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { env } from '../../config/env.js';
import { prisma } from '../../common/prisma.js';
import { badRequest, conflict, forbidden, unauthorized } from '../../common/errors.js';
import { hmac, randomDigits, randomToken, sha256, timingSafeEqualHex } from '../../common/crypto.js';
import { consume, cooldown } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { audit } from '../../common/audit.js';
import { logger } from '../../common/logger.js';
import { otpPrintedOnly, otpProvider } from '../../providers/index.js';
import { ageFromDob } from '../profiles/profile.helpers.js';
import { disconnectSession, disconnectUser } from '../../realtime/socket.js';
import { verifyProviderToken } from './auth.social.js';
import { announceNewDevice, isNewDevice } from './newDevice.js';

// ─────────────────────────────────────────────────────────── Identifiers

/** FR-AUTH-03: normalize phone numbers to E.164 (India default) and emails to lower case. */
export function normalizeIdentifier(channel, raw) {
  if (channel === 'phone') {
    const phone = parsePhoneNumberFromString(String(raw).trim(), 'IN');
    if (!phone?.isValid()) throw badRequest('AUTH_INVALID_PHONE', 'Enter a valid mobile number');
    return phone.number;
  }
  const email = String(raw).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw badRequest('AUTH_INVALID_EMAIL', 'Enter a valid email address');
  }
  return email;
}

export const identifierField = (channel) => (channel === 'phone' ? 'phone_e164' : 'email');
export const riskSubject = (identifier) => hmac(env.RISK_HASH_SECRET, identifier);
const otpHash = (identifier, code) => hmac(env.OTP_HASH_SECRET, `${identifier}:${code}`);

// Master OTP (MASTER_OTP_CODE): an empty identifier list means every identifier, refused in production (config/env.js).
const masterIdentifiers = new Set(
  env.MASTER_OTP_IDENTIFIERS.split(',')
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((raw) => {
      try {
        return normalizeIdentifier(raw.includes('@') ? 'email' : 'phone', raw);
      } catch {
        throw new Error(`MASTER_OTP_IDENTIFIERS: "${raw}" is not a valid phone number or email`);
      }
    }),
);
const usesMasterOtp = (identifier) =>
  Boolean(env.MASTER_OTP_CODE) && (masterIdentifiers.size === 0 || masterIdentifiers.has(identifier));

// ─────────────────────────────────────────────────────────── OTP

export async function requestOtp({ channel, identifier: raw, ip, deviceId }) {
  const s = await getSettings();
  const identifier = normalizeIdentifier(channel, raw);

  // SRS §7.2: 5/hour per identifier, 30s resend cooldown, per-IP and per-device caps. A master identifier
  // (MASTER_OTP_IDENTIFIERS) is never sent anything, so its per-identifier cap would only lock testers out;
  // the per-IP and per-device caps, the code's expiry and its attempt limit still apply.
  if (!usesMasterOtp(identifier)) await consume(`otp:id:${sha256(identifier)}`, s['otp.per_identifier_per_hour'], 3600, 'AUTH_OTP_RATE_LIMITED', 'Too many codes requested. Try again later.');
  await consume(`otp:ip:${ip}`, s['otp.per_ip_per_hour'], 3600, 'AUTH_OTP_RATE_LIMITED', 'Too many codes requested. Try again later.');
  if (deviceId) {
    await consume(`otp:dev:${sha256(deviceId)}`, s['otp.per_ip_per_hour'], 3600, 'AUTH_OTP_RATE_LIMITED', 'Too many codes requested. Try again later.');
  }
  await cooldown(`otp:${sha256(identifier)}`, s['otp.resend_cooldown_seconds'], 'AUTH_OTP_COOLDOWN', 'Please wait before requesting another code');

  // Master identifiers still go through the IP and device limits, expiry and attempt caps; only the code is fixed.
  const master = usesMasterOtp(identifier);
  const code = master ? env.MASTER_OTP_CODE : randomDigits(6);
  await prisma.tbl_otp_request.create({
    data: {
      channel,
      identifier,
      code_hash: otpHash(identifier, code),
      expires_at: new Date(Date.now() + s['otp.ttl_seconds'] * 1000),
      request_ip: ip,
      device_id: deviceId ?? null,
    },
  });
  if (master) logger.info({ channel }, 'master OTP issued; nothing sent');
  else await otpProvider.send({ channel, identifier, code });

  // The response is identical whether or not an account exists (prevents enumeration).
  // A console sender delivers nothing to a phone or inbox, so development builds get the code back to fill in.
  // config/env.js refuses to start with the console provider in production, so this never leaves development.
  const devCode = otpPrintedOnly(channel) && !master ? { devCode: code } : {};
  return { expiresInSeconds: s['otp.ttl_seconds'], resendAfterSeconds: s['otp.resend_cooldown_seconds'], ...devCode };
}

/**
 * Checks and consumes a code sent to `identifier`: attempt caps, expiry and single use apply. Used
 * for sign-in and for re-confirming identity (account deletion, changing phone or email).
 */
export async function consumeOtp({ channel, identifier, code }) {
  const s = await getSettings();
  const otp = await prisma.tbl_otp_request.findFirst({
    where: { identifier, channel, consumed_at: null, expires_at: { gt: new Date() } },
    orderBy: { otp_id: 'desc' },
  });
  if (!otp) throw badRequest('AUTH_OTP_EXPIRED', 'This code has expired. Request a new one.');
  if (otp.attempts >= s['otp.max_attempts']) throw tooManyAttempts();

  if (!timingSafeEqualHex(otp.code_hash, otpHash(identifier, String(code)))) {
    const updated = await prisma.tbl_otp_request.update({ where: { otp_id: otp.otp_id }, data: { attempts: { increment: 1 } } });
    if (updated.attempts >= s['otp.max_attempts']) throw tooManyAttempts();
    throw badRequest('AUTH_OTP_INVALID', 'That code is not correct');
  }

  // Consume atomically so a code can be used only once even under concurrent requests.
  const consumed = await prisma.tbl_otp_request.updateMany({
    where: { otp_id: otp.otp_id, consumed_at: null },
    data: { consumed_at: new Date() },
  });
  if (consumed.count !== 1) throw badRequest('AUTH_OTP_EXPIRED', 'This code has expired. Request a new one.');
}

export async function verifyOtp({ channel, identifier: raw, code, device, ip }) {
  const identifier = normalizeIdentifier(channel, raw);
  await consumeOtp({ channel, identifier, code });
  return signInVerified({ channel, identifier, device, ip, method: channel });
}

/**
 * Google / Apple sign-in: the provider-verified email stands in for a confirmed email OTP, so the same
 * account is reached either way and new members still go through registration (18+ gate, consent).
 */
export async function socialSignIn({ provider, credential, device, ip }) {
  const s = await getSettings();
  await consume(`social:ip:${ip}`, s['otp.per_ip_per_hour'], 3600, 'AUTH_RATE_LIMITED', 'Too many sign-in attempts. Try again later.');
  const identifier = normalizeIdentifier('email', await verifyProviderToken(provider, credential));
  return signInVerified({ channel: 'email', identifier, device, ip, method: provider });
}

/** Signs in the member who owns a just-verified identifier, or hands back a registration token for a new one. */
async function signInVerified({ channel, identifier, device, ip, method }) {
  const user = await prisma.tbl_user_master.findUnique({ where: { [identifierField(channel)]: identifier }, include: { profile: { select: { user_id: true } } } });
  // An account whose sign-up stopped before its profile was saved goes through registration again
  // (date of birth + consent); register() then completes that account instead of creating a new one.
  if (user && !user.is_deleted && user.account_status !== 'deleted' && user.profile) {
    const newDevice = await isNewDevice(user.user_id, device?.deviceId);
    const tokens = await issueSession(user.user_id, device, ip);
    await audit({ actorType: 'user', actorId: user.user_id, action: 'auth.sign_in', metadata: { channel, method, ...(newDevice && { newDevice }) } });
    if (newDevice) await announceNewDevice(user, device);
    return { registrationRequired: false, ...tokens };
  }

  const registrationToken = jwt.sign({ sub: identifier, ch: channel }, env.JWT_ACCESS_SECRET, {
    audience: 'registration',
    expiresIn: '30m',
  });
  return { registrationRequired: true, registrationToken };
}

const tooManyAttempts = () =>
  forbidden('AUTH_OTP_LOCKED', 'Too many incorrect attempts. Request a new code.');

// ─────────────────────────────────────────────────────────── Registration

/**
 * FR-AUTH-04/05: the 18+ gate runs BEFORE any account row exists. Under-18 submissions
 * create no account and the identifier is blocked from retrying for a cool-down period.
 */
export async function register({ registrationToken, dateOfBirth, ageConfirmed, termsVersion, privacyVersion, device, ip, userAgent }) {
  let claims;
  try {
    claims = jwt.verify(registrationToken, env.JWT_ACCESS_SECRET, { audience: 'registration' });
  } catch {
    throw unauthorized('AUTH_REGISTRATION_EXPIRED', 'Your verification expired. Please verify again.');
  }
  const identifier = claims.sub;
  const channel = claims.ch;
  const s = await getSettings();
  const subject = riskSubject(identifier);

  const blocked = await prisma.tbl_risk_signal.findFirst({
    where: { subject_hash: subject, signal_type: 'underage_attempt', retain_until: { gt: new Date() } },
  });
  if (blocked) throw forbidden('AUTH_UNDERAGE', 'Zuneio is only for adults aged 18 and over');
  // A banned member who deleted their account cannot start over with the same phone or email.
  const evading = await prisma.tbl_risk_signal.findFirst({
    where: { subject_hash: subject, signal_type: 'banned_identifier', retain_until: { gt: new Date() } },
  });
  if (evading) throw forbidden('AUTH_ACCOUNT_BANNED', 'This phone number or email can’t be used to join Zuneio');

  const dob = new Date(`${dateOfBirth}T00:00:00.000Z`);
  if (!ageConfirmed || ageFromDob(dob) < 18) {
    await prisma.tbl_risk_signal.create({
      data: {
        subject_hash: subject,
        signal_type: 'underage_attempt',
        retain_until: new Date(Date.now() + s['underage.block_days'] * 86_400_000),
      },
    });
    await audit({ actorType: 'system', action: 'auth.underage_blocked', metadata: { channel } });
    throw forbidden('AUTH_UNDERAGE', 'Zuneio is only for adults aged 18 and over');
  }

  if (termsVersion !== env.TERMS_VERSION || privacyVersion !== env.PRIVACY_VERSION) {
    throw badRequest('AUTH_POLICY_OUTDATED', 'Please review and accept the latest terms and privacy notice', {
      termsVersion: env.TERMS_VERSION,
      privacyVersion: env.PRIVACY_VERSION,
    });
  }

  const existing = await prisma.tbl_user_master.findUnique({
    where: { [identifierField(channel)]: identifier },
    include: { profile: { select: { user_id: true } }, preference: { select: { user_id: true } } },
  });
  if (existing && (existing.profile || existing.is_deleted || existing.account_status === 'deleted')) {
    throw conflict('AUTH_ALREADY_REGISTERED', 'This account already exists. Please sign in.');
  }

  const evidence = { ip, userAgent: userAgent?.slice(0, 300) ?? null, channel };
  const consents = [
    { purpose: 'age_18_plus', notice_version: env.TERMS_VERSION, granted: true, evidence },
    { purpose: 'terms', notice_version: env.TERMS_VERSION, granted: true, evidence },
    { purpose: 'privacy', notice_version: env.PRIVACY_VERSION, granted: true, evidence },
  ];

  // Repair: an earlier sign-up created the account but not its profile (it stopped part-way). Finish that
  // account with the date of birth just given, so the member keeps their ID and nothing is duplicated.
  if (existing) {
    await prisma.$transaction(async (tx) => {
      await tx.tbl_user_profile.create({ data: { user_id: existing.user_id, date_of_birth: dob, onboarding_step: 'registered' } });
      if (!existing.preference) await tx.tbl_user_preference.create({ data: { user_id: existing.user_id } });
      await tx.tbl_consent_record.createMany({ data: consents.map((c) => ({ ...c, user_id: existing.user_id })) });
      await tx.tbl_user_master.update({
        where: { user_id: existing.user_id },
        data: { account_status: 'onboarding', age_assurance_status: 'self_declared', age_confirmed_at: new Date() },
      });
      await audit({ actorType: 'user', actorId: existing.user_id, action: 'user.registration_completed', metadata: { channel, repaired: true } }, tx);
    });
    return issueSession(existing.user_id, device, ip);
  }

  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.tbl_user_master.create({
      data: {
        [identifierField(channel)]: identifier,
        account_status: 'onboarding',
        age_assurance_status: 'self_declared',
        age_confirmed_at: new Date(),
        profile: { create: { date_of_birth: dob, onboarding_step: 'registered' } },
        preference: { create: {} },
        consents: { create: consents },
      },
    });
    await audit({ actorType: 'user', actorId: created.user_id, action: 'user.registered', metadata: { channel } }, tx);
    return created;
  });

  return issueSession(user.user_id, device, ip);
}

// ─────────────────────────────────────────────────────────── Sessions

function signAccess(userId, sessionId) {
  return jwt.sign({ sub: userId.toString(), sid: sessionId.toString() }, env.JWT_ACCESS_SECRET, {
    audience: 'member',
    expiresIn: env.JWT_ACCESS_TTL_SECONDS,
  });
}

export async function issueSession(userId, device = {}, ip) {
  const refreshToken = randomToken(48);
  const session = await prisma.tbl_user_session.create({
    data: {
      user_id: userId,
      refresh_token_hash: sha256(refreshToken),
      device_id: device.deviceId ?? null,
      device_name: device.deviceName?.slice(0, 100) ?? null,
      platform: device.platform ?? null,
      ip_address: ip ?? null,
      expires_at: new Date(Date.now() + env.REFRESH_TTL_DAYS * 86_400_000),
    },
  });
  return {
    accessToken: signAccess(userId, session.session_id),
    accessTokenExpiresIn: env.JWT_ACCESS_TTL_SECONDS,
    refreshToken,
  };
}

/** Rotating refresh tokens; presenting a revoked token signals theft and revokes every session. */
export async function refresh({ refreshToken, ip, deviceId }) {
  const session = await prisma.tbl_user_session.findUnique({ where: { refresh_token_hash: sha256(refreshToken) } });
  if (!session) throw unauthorized('AUTH_SESSION_REVOKED', 'Please sign in again');

  if (session.revoked_at) {
    if (session.revoked_reason === 'rotated') {
      await prisma.tbl_user_session.updateMany({
        where: { user_id: session.user_id, revoked_at: null },
        data: { revoked_at: new Date(), revoked_reason: 'refresh_reuse_detected' },
      });
      await audit({ actorType: 'system', action: 'auth.refresh_reuse_detected', objectType: 'user', objectId: session.user_id });
      disconnectUser(session.user_id);
    }
    throw unauthorized('AUTH_SESSION_REVOKED', 'Please sign in again');
  }
  if (session.expires_at < new Date()) throw unauthorized('AUTH_SESSION_REVOKED', 'Please sign in again');

  const user = await prisma.tbl_user_master.findUnique({ where: { user_id: session.user_id } });
  if (!user || user.is_deleted || user.account_status === 'deleted') throw unauthorized('AUTH_SESSION_REVOKED', 'Please sign in again');

  // Rotate: the old row keeps its hash marked "rotated" for reuse detection; a new row carries the session on.
  const next = randomToken(48);
  const created = await prisma.$transaction(async (tx) => {
    const revoked = await tx.tbl_user_session.updateMany({
      where: { session_id: session.session_id, revoked_at: null },
      data: { revoked_at: new Date(), revoked_reason: 'rotated' },
    });
    if (revoked.count !== 1) throw unauthorized('AUTH_SESSION_REVOKED', 'Please sign in again');
    return tx.tbl_user_session.create({
      data: {
        user_id: session.user_id,
        refresh_token_hash: sha256(next),
        // Sessions from before the app said which device it is on learn it here.
        device_id: session.device_id ?? deviceId ?? null,
        device_name: session.device_name,
        platform: session.platform,
        ip_address: ip ?? session.ip_address,
        expires_at: new Date(Date.now() + env.REFRESH_TTL_DAYS * 86_400_000),
      },
    });
  });
  return {
    accessToken: signAccess(session.user_id, created.session_id),
    accessTokenExpiresIn: env.JWT_ACCESS_TTL_SECONDS,
    refreshToken: next,
  };
}

export async function revokeSession(userId, sessionId, reason) {
  const result = await prisma.tbl_user_session.updateMany({
    where: { session_id: sessionId, user_id: userId, revoked_at: null },
    data: { revoked_at: new Date(), revoked_reason: reason },
  });
  if (result.count !== 1) return false;
  disconnectSession(sessionId);
  // A signed-out device must stop getting this member's notifications.
  const { device_id: deviceId } = await prisma.tbl_user_session.findUnique({ where: { session_id: sessionId }, select: { device_id: true } });
  if (deviceId) await prisma.tbl_device_token.deleteMany({ where: { user_id: userId, device_id: deviceId } });
  return true;
}

export async function listSessions(userId, currentSessionId) {
  const rows = await prisma.tbl_user_session.findMany({
    where: { user_id: userId, revoked_at: null, expires_at: { gt: new Date() } },
    orderBy: { last_activity_at: 'desc' },
  });
  return rows.map((s) => ({
    id: s.session_id.toString(),
    deviceName: s.device_name,
    platform: s.platform,
    lastActivityAt: s.last_activity_at,
    createdAt: s.created_date,
    current: s.session_id === currentSessionId,
  }));
}
