import { readFileSync } from 'node:fs';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { logger } from '../../common/logger.js';

/**
 * Firebase Cloud Messaging HTTP v1 adapter (Android directly, iOS through APNs). Authenticates
 * with a service-account key (FCM_SERVICE_ACCOUNT_FILE); the OAuth token is cached until shortly
 * before it expires. Returns tokens FCM reports as unregistered so the caller can delete them.
 */
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
let account;
let cached = { token: null, expiresAt: 0 };

function serviceAccount() {
  account ??= JSON.parse(readFileSync(env.FCM_SERVICE_ACCOUNT_FILE, 'utf8'));
  return account;
}

async function accessToken() {
  if (cached.token && Date.now() < cached.expiresAt - 300_000) return cached.token;
  const sa = serviceAccount();
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign({ iss: sa.client_email, scope: SCOPE, aud: sa.token_uri, iat: now, exp: now + 3600 }, sa.private_key, { algorithm: 'RS256' });
  const res = await fetch(sa.token_uri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`FCM auth failed with HTTP ${res.status}`);
  const body = await res.json();
  cached = { token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
  return cached.token;
}

const UNREGISTERED = new Set(['UNREGISTERED', 'INVALID_ARGUMENT']);

export const fcmPush = {
  async send({ tokens, title, body, data }) {
    const sa = serviceAccount();
    const bearer = await accessToken();
    const invalidTokens = [];
    let failures = 0;
    await Promise.all(
      tokens.map(async (token) => {
        const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
          method: 'POST',
          headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            message: {
              token,
              notification: { title, body },
              data,
              android: { priority: 'high', notification: { channel_id: 'zuneio_default' } },
              apns: { payload: { aps: { sound: 'default' } } },
            },
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) return;
        const detail = await res.json().catch(() => ({}));
        const status = detail?.error?.details?.find((d) => d.errorCode)?.errorCode ?? detail?.error?.status;
        if (res.status === 404 || UNREGISTERED.has(status)) invalidTokens.push(token);
        else failures += 1;
      }),
    );
    if (failures && failures === tokens.length - invalidTokens.length) {
      logger.warn({ failures }, 'FCM rejected every delivery attempt');
      throw new Error('FCM delivery failed'); // retried by the queue
    }
    return { invalidTokens };
  },
};
