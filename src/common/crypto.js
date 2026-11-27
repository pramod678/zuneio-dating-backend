import crypto from 'node:crypto';
import { env } from '../config/env.js';

export const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

export const hmac = (secret, value) => crypto.createHmac('sha256', secret).update(value).digest('hex');

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

export function timingSafeEqualHex(a, b) {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** Uniformly random numeric code, e.g. for OTPs. */
export function randomDigits(length) {
  let out = '';
  for (let i = 0; i < length; i += 1) out += crypto.randomInt(0, 10).toString();
  return out;
}

const encKey = () => Buffer.from(env.ADMIN_MFA_ENC_KEY, 'hex');

/** AES-256-GCM; output is iv.tag.ciphertext in base64url. */
export function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), ct].map((b) => b.toString('base64url')).join('.');
}

export function decrypt(payload) {
  const [iv, tag, ct] = payload.split('.').map((p) => Buffer.from(p, 'base64url'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', encKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

const messageKeys = env.MESSAGE_ENC_KEYS.split(',').map((entry) => {
  const [id, hex] = entry.split(':');
  return [id, Buffer.from(hex, 'hex')];
});
const messageKeyById = new Map(messageKeys);
export const activeMessageKeyId = messageKeys[0][0];

/**
 * Member content at rest (FR-MSG-05): AES-256-GCM under the newest MESSAGE_ENC_KEYS entry,
 * stored as keyId.iv.tag.ciphertext. `context` is bound as associated data, so a ciphertext
 * copied into another conversation or record no longer decrypts.
 */
export function sealText(plain, context) {
  const [keyId, key] = messageKeys[0];
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [keyId, ...[iv, cipher.getAuthTag(), ct].map((b) => b.toString('base64url'))].join('.');
}

export function openText(payload, context) {
  const [keyId, ...parts] = payload.split('.');
  const key = messageKeyById.get(keyId);
  if (!key) throw new Error(`Message key "${keyId}" is not in MESSAGE_ENC_KEYS`);
  const [iv, tag, ct] = parts.map((p) => Buffer.from(p, 'base64url'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

/** Human-friendly reference IDs without ambiguous characters. */
export function referenceCode(prefix) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i += 1) code += alphabet[crypto.randomInt(0, alphabet.length)];
  return `${prefix}-${code}`;
}
