import { env } from '../../config/env.js';

const BASE = 'https://control.msg91.com/api/v5';

async function call(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { authkey: env.MSG91_AUTH_KEY, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const json = await res.json().catch(() => ({}));
  // MSG91 answers 200 with { type: 'error' } for rejected requests.
  if (!res.ok || json.type === 'error') {
    throw new Error(`MSG91 request failed (${res.status}): ${json.message ?? 'no message'}`);
  }
}

/** MSG91: SMS OTP for phone sign-in, transactional email for email sign-in. */
export const msg91Otp = {
  async send({ channel, identifier, code }) {
    if (channel === 'phone') {
      const params = new URLSearchParams({ template_id: env.MSG91_SMS_TEMPLATE_ID, mobile: identifier.replace(/^\+/, ''), otp: code });
      return call(`${BASE}/otp?${params}`, {});
    }
    return call(`${BASE}/email/send`, {
      recipients: [{ to: [{ email: identifier }], variables: { otp: code } }],
      from: { email: env.MSG91_EMAIL_FROM },
      domain: env.MSG91_EMAIL_DOMAIN,
      template_id: env.MSG91_EMAIL_TEMPLATE_ID,
    });
  },
};
