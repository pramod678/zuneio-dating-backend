import crypto from 'node:crypto';
import { promisify } from 'node:util';
import bcrypt from 'bcryptjs';

/**
 * Staff password policy: length over complexity (NIST SP 800-63B), no obvious words and no
 * part of the account's own email. Returns a message describing the problem, or null.
 */
const COMMON = ['password', 'passw0rd', 'zuneio', 'admin', 'welcome', 'qwerty', 'letmein', '123456', 'iloveyou', 'changeme'];

export function passwordProblem(password, email = '') {
  if (password.length < 12) return 'Use at least 12 characters';
  if (password.length > 200) return 'Use at most 200 characters';
  if (new Set(password).size < 5) return 'Use a less repetitive password';
  const lower = password.toLowerCase();
  if (COMMON.some((w) => lower.includes(w))) return 'Avoid common words such as "password" or "admin"';
  const local = email.split('@')[0]?.toLowerCase() ?? '';
  if (local.length >= 3 && lower.includes(local)) return 'Do not include your email address';
  return null;
}

// ───────────────────────────────────────────── hashing

/**
 * Staff passwords are hashed with Argon2id (RFC 9106) using Node's built-in `crypto.argon2` (Node ≥ 24.7,
 * no native add-on) and stored as a PHC string: $argon2id$v=19$m=…,t=…,p=…$<salt>$<hash>.
 * Older bcrypt hashes still verify and are replaced with Argon2id at the next successful sign-in
 * (`needsRehash`), so nobody is locked out by the change.
 */
const argon2 = promisify(crypto.argon2);

/** RFC 9106 §4, second recommended option: 64 MiB, 3 passes, 4 lanes. */
export const ARGON2_PARAMS = Object.freeze({ memory: 65536, passes: 3, parallelism: 4, tagLength: 32 });
const SALT_BYTES = 16;
const PHC = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

const b64 = (buf) => buf.toString('base64').replace(/=+$/, '');
const unb64 = (s) => Buffer.from(s, 'base64');

const derive = (password, nonce, p) =>
  argon2('argon2id', {
    message: Buffer.from(String(password), 'utf8'),
    nonce,
    memory: p.memory,
    passes: p.passes,
    parallelism: p.parallelism,
    tagLength: p.tagLength,
  });

export async function hashPassword(password, params = ARGON2_PARAMS) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const tag = await derive(password, salt, params);
  return `$argon2id$v=19$m=${params.memory},t=${params.passes},p=${params.parallelism}$${b64(salt)}$${b64(tag)}`;
}

function parsePhc(stored) {
  const m = PHC.exec(stored);
  if (!m) return null;
  const tag = unb64(m[5]);
  return { memory: Number(m[1]), passes: Number(m[2]), parallelism: Number(m[3]), tagLength: tag.length, salt: unb64(m[4]), tag };
}

/**
 * Checks a password against a stored Argon2id or legacy bcrypt hash.
 * `needsRehash` is true after a correct password when the hash is bcrypt or uses weaker Argon2
 * parameters than today's.
 */
export async function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored) return { ok: false, needsRehash: false };
  if (stored.startsWith('$2')) {
    const ok = await bcrypt.compare(String(password), stored);
    return { ok, needsRehash: ok };
  }
  const p = parsePhc(stored);
  if (!p) return { ok: false, needsRehash: false };
  const tag = await derive(password, p.salt, p);
  const ok = tag.length === p.tag.length && crypto.timingSafeEqual(tag, p.tag);
  const weaker = p.memory < ARGON2_PARAMS.memory || p.passes < ARGON2_PARAMS.passes || p.parallelism < ARGON2_PARAMS.parallelism;
  return { ok, needsRehash: ok && weaker };
}
