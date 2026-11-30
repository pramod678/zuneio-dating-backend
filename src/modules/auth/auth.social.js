import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { AppError, badRequest, unauthorized } from '../../common/errors.js';

// "Continue with Google" / "Sign in with Apple" (same approach as the Zuneio Musix Studio app): the app gets
// an ID token from the native sign-in sheet and the API checks it against the provider's published keys.
// The result is an email the provider has verified, which signs in exactly like an email whose OTP was
// confirmed, so new members still pass the 18+ / consent registration step.

const KEYS_TTL_MS = 60 * 60 * 1000;
const audiences = (list) =>
  list
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

export const providers = {
  google: {
    label: 'Google',
    jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs',
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
    audiences: () => audiences(env.GOOGLE_CLIENT_IDS),
  },
  apple: {
    label: 'Apple',
    jwksUrl: 'https://appleid.apple.com/auth/keys',
    issuers: ['https://appleid.apple.com'],
    audiences: () => audiences(env.APPLE_CLIENT_IDS),
  },
};

const keyCache = new Map(); // provider → { fetchedAt, keys }

/** Tests only: serve these JWKS keys instead of fetching them. `null` clears every override. */
export function setProviderKeysForTest(provider, keys) {
  if (provider === null) keyCache.clear();
  else keyCache.set(provider, { fetchedAt: Number.MAX_SAFE_INTEGER, keys });
}

async function signingKey(provider, kid) {
  const cfg = providers[provider];
  let cached = keyCache.get(provider);
  const find = () => cached?.keys.find((k) => k.kid === kid);
  // Refetch when stale or when the token names a key we have not seen (providers rotate keys).
  if (!find() || Date.now() - cached.fetchedAt > KEYS_TTL_MS) {
    if (cached?.fetchedAt !== Number.MAX_SAFE_INTEGER) {
      const res = await fetch(cfg.jwksUrl, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`${cfg.label} signing keys answered ${res.status}`);
      cached = { fetchedAt: Date.now(), keys: (await res.json()).keys ?? [] };
      keyCache.set(provider, cached);
    }
  }
  const jwk = find();
  if (!jwk) throw new Error(`Unknown ${cfg.label} signing key`);
  return crypto.createPublicKey({ key: jwk, format: 'jwk' });
}

/** Returns the provider-verified, lower-cased email for a Google or Apple ID token, or throws a 4xx AppError. */
export async function verifyProviderToken(provider, credential) {
  const cfg = providers[provider];
  const audience = cfg.audiences();
  if (audience.length === 0) {
    throw new AppError(503, 'AUTH_PROVIDER_DISABLED', `${cfg.label} sign-in is not available yet. Use your phone or email.`);
  }

  let payload;
  try {
    const { header } = jwt.decode(credential, { complete: true }) ?? {};
    if (!header?.kid) throw new Error('token has no key id');
    const key = await signingKey(provider, header.kid);
    payload = jwt.verify(credential, key, { algorithms: ['RS256'], issuer: cfg.issuers, audience });
  } catch {
    throw unauthorized('AUTH_PROVIDER_INVALID', `${cfg.label} sign-in failed. Please try again.`);
  }

  const verified = payload.email_verified === true || payload.email_verified === 'true';
  if (!payload.email || !verified) {
    throw badRequest('AUTH_PROVIDER_EMAIL_UNVERIFIED', `Your ${cfg.label} account has no verified email. Use your phone or email instead.`);
  }
  return String(payload.email).trim().toLowerCase();
}
