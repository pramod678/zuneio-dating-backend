import { env } from '../../config/env.js';

async function post(url, init) {
  const res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(10_000), ...init });
  if (!res.ok) {
    const json = await res.json().catch(() => ({}));
    throw new Error(`${new URL(url).hostname} request failed (${res.status}): ${json.message ?? json.errors?.[0]?.message ?? 'no message'}`);
  }
}

/** Twilio SMS for phone sign-in; SendGrid (Twilio's email service) for email sign-in. */
export const twilioOtp = {
  async send({ channel, identifier, code }) {
    if (channel === 'phone') {
      const body = new URLSearchParams({ To: identifier, Body: `${code} is your Zuneio verification code. Don't share it with anyone.` });
      if (env.TWILIO_MESSAGING_SERVICE_SID) body.set('MessagingServiceSid', env.TWILIO_MESSAGING_SERVICE_SID);
      else body.set('From', env.TWILIO_FROM);
      const auth = Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');
      return post(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
        headers: { authorization: `Basic ${auth}`, 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
    }
    return post('https://api.sendgrid.com/v3/mail/send', {
      headers: { authorization: `Bearer ${env.SENDGRID_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: identifier }] }],
        from: { email: env.EMAIL_FROM },
        subject: 'Your Zuneio verification code',
        content: [{ type: 'text/plain', value: `${code} is your Zuneio verification code. Don't share it with anyone.` }],
      }),
    });
  },
};
