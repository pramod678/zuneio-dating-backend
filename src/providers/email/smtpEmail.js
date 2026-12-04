import nodemailer from 'nodemailer';
import { env } from '../../config/env.js';

/** SMTP mail (EMAIL_PROVIDER=smtp), e.g. Gmail with an app password. Port 465 uses TLS from the start; others use STARTTLS. */
let transport;
const mailer = () =>
  (transport ??= nodemailer.createTransport({
    host: env.MAIL_HOST,
    port: env.MAIL_PORT,
    secure: env.MAIL_PORT === 465,
    auth: { user: env.MAIL_USER, pass: env.MAIL_PASSWORD },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  }));

export const smtpEmail = {
  /** send({ to, subject, text, html? }) -> Promise<void> */
  async send({ to, subject, text, html }) {
    // Replies go to the support inbox, whichever account sends.
    await mailer().sendMail({ from: env.MAIL_FROM, to, subject, text, html, ...(env.SUPPORT_EMAIL && { replyTo: env.SUPPORT_EMAIL }) });
  },
};

/** Email sign-in codes over SMTP; phone codes stay with OTP_PROVIDER. */
export const smtpEmailOtp = {
  async send({ identifier, code }) {
    const text = `${code} is your Zuneio verification code. It expires soon. Don't share it with anyone.`;
    await smtpEmail.send({
      to: identifier,
      subject: 'Your Zuneio verification code',
      text,
      html: `<p style="font-family:sans-serif;font-size:16px">Your Zuneio verification code is</p><p style="font-family:sans-serif;font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p><p style="font-family:sans-serif;color:#666">It expires soon. Don't share it with anyone.</p>`,
    });
  },
};
