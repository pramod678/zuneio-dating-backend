import jwt from 'jsonwebtoken';
import { firebaseServiceAccount } from '../../config/env.js';

/**
 * Google Cloud Vision (MODERATION_PROVIDER=vision): SafeSearch and face detection on each processed
 * photo, signed in with the same service-account key as push (FIREBASE_SERVICE_ACCOUNT); the Cloud
 * Vision API must be enabled in that Google Cloud project.
 *
 * Likelihoods run UNKNOWN < VERY_UNLIKELY < UNLIKELY < POSSIBLE < LIKELY < VERY_LIKELY.
 * - reject: adult or violence VERY_LIKELY (clear policy breaches never reach a profile).
 * - review: adult or violence POSSIBLE/LIKELY, racy VERY_LIKELY, medical (gore) LIKELY+, or any
 *   UNKNOWN (Vision could not tell): a person decides.
 * - approve: everything else.
 * Errors throw; media.processor.js then sends the photo to staff review (never approves unchecked).
 */
const SCOPE = 'https://www.googleapis.com/auth/cloud-vision';
const ENDPOINT = 'https://vision.googleapis.com/v1/images:annotate';
const LEVEL = { UNKNOWN: -1, VERY_UNLIKELY: 0, UNLIKELY: 1, POSSIBLE: 2, LIKELY: 3, VERY_LIKELY: 4 };
let cached = { token: null, expiresAt: 0 };

async function accessToken() {
  if (cached.token && Date.now() < cached.expiresAt - 300_000) return cached.token;
  const sa = firebaseServiceAccount;
  if (!sa) throw new Error('FIREBASE_SERVICE_ACCOUNT is not set');
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign({ iss: sa.client_email, scope: SCOPE, aud: sa.token_uri, iat: now, exp: now + 3600 }, sa.private_key, { algorithm: 'RS256' });
  const res = await fetch(sa.token_uri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Google auth failed with HTTP ${res.status}`);
  const body = await res.json();
  cached = { token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
  return cached.token;
}

/** The decision for a SafeSearch result (exported for tests). */
export function decide(safe) {
  const l = (k) => LEVEL[safe?.[k]] ?? -1;
  if (l('adult') >= 4 || l('violence') >= 4) return 'reject';
  if (['adult', 'violence', 'racy', 'medical'].some((k) => l(k) === -1)) return 'review';
  if (l('adult') >= 2 || l('violence') >= 2 || l('racy') >= 4 || l('medical') >= 3) return 'review';
  return 'approve';
}

export const visionModeration = {
  name: 'vision',
  async checkImage(buffer) {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json', 'x-goog-user-project': firebaseServiceAccount.project_id },
      body: JSON.stringify({
        requests: [{ image: { content: buffer.toString('base64') }, features: [{ type: 'SAFE_SEARCH_DETECTION' }, { type: 'FACE_DETECTION', maxResults: 10 }] }],
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Cloud Vision HTTP ${res.status}: ${body.error?.status ?? ''} ${body.error?.details?.[0]?.reason ?? ''}`.trim());
    const r = body.responses?.[0] ?? {};
    if (r.error) throw new Error(`Cloud Vision: ${r.error.message}`);
    const safe = r.safeSearchAnnotation ?? {};
    const labels = {
      adult: safe.adult ?? 'UNKNOWN',
      racy: safe.racy ?? 'UNKNOWN',
      violence: safe.violence ?? 'UNKNOWN',
      medical: safe.medical ?? 'UNKNOWN',
      spoof: safe.spoof ?? 'UNKNOWN',
      faces: r.faceAnnotations?.length ?? 0,
    };
    return { decision: decide(safe), labels };
  },
};
