/**
 * Provider registry. Every external dependency sits behind a small interface so a real
 * vendor adapter can replace the dev adapter without touching business logic.
 * Dev adapters (console) are rejected at startup in production (see config/env.js).
 *
 *   otp.send({ channel, identifier, code })            -> Promise<void>
 *   email.send({ to, subject, text, html? })            -> Promise<void> (EMAIL_PROVIDER=smtp; also sends email codes)
 *   storage.createUploadUrl({ key, mimeType, maxBytes }) -> { url, method, headers }
 *   storage.read(key) / storage.write(key, buf) / storage.remove(key)
 *   storage.createDownloadUrl(key, ttlSeconds, { contentType?, fileName? }) -> string
 *   storage.createPublicUrl(key) -> string (bucket's public domain when set; only media/ and masters/ keys)
 *   push.send({ userId, tokens, title, body, data })    -> Promise<void>
 *   moderation.checkImage(buffer, { requireFace? })     -> { decision: 'approve'|'review'|'reject', labels }
 *   errorReporter.capture(err, context)                 -> void (never throws)
 *   billing.verify / subscriptionState / parseNotification / refund (see billing/devBilling.js); the
 *     `platform` picks the adapter: razorpay → billing/razorpayBilling.js, the stores → BILLING_PROVIDER
 *   verification.submit(case)                           -> { status: 'pending', providerRef } (see verification/)
 *   ai.generate({ system, input, schema })              -> { output, model, inputTokens, outputTokens, costMicros }
 *     null with AI_PROVIDER=local: the built-in ideas in modules/ai/rules are used (see ai/claudeAi.js)
 *   gifs.enabled() / trending(offset) / search(q, offset) / get(id)   (see gifs/giphy.js, gifs/notoEmoji.js)
 *
 * push.send may return { invalidTokens } so uninstalled devices are cleaned up.
 */
import { env, isProd } from '../config/env.js';
import { badRequest } from '../common/errors.js';
import { consoleOtp } from './otp/consoleOtp.js';
import { msg91Otp } from './otp/msg91Otp.js';
import { noneOtp } from './otp/noneOtp.js';
import { twilioOtp } from './otp/twilioOtp.js';
import { smtpEmail, smtpEmailOtp } from './email/smtpEmail.js';
import { consolePush } from './push/consolePush.js';
import { fcmPush } from './push/fcmPush.js';
import { logReporter } from './errors/logReporter.js';
import { webhookReporter } from './errors/webhookReporter.js';
import { manualModeration } from './moderation/manualModeration.js';
import { localModeration } from './moderation/localModeration.js';
import { manualVerification } from './verification/manualVerification.js';
import { localVerification } from './verification/localVerification.js';
import { devBilling } from './billing/devBilling.js';
import { razorpayBilling, razorpayOff } from './billing/razorpayBilling.js';
import { createS3Storage } from './storage/s3Storage.js';
import { giphy } from './gifs/giphy.js';
import { notoEmoji } from './gifs/notoEmoji.js';
import { claudeAi } from './ai/claudeAi.js';

const unimplemented = [];

function notConfigured(name, value) {
  unimplemented.push(`${name}=${value}`);
  return new Proxy({}, {
    get() {
      throw new Error(`${name}=${value} is not implemented yet; add an adapter in src/providers/`);
    },
  });
}

const otpSender = { console: consoleOtp, msg91: msg91Otp, twilio: twilioOtp, none: noneOtp }[env.OTP_PROVIDER] ?? notConfigured('OTP_PROVIDER', env.OTP_PROVIDER);
// EMAIL_PROVIDER=smtp takes over email codes; phone codes always go through OTP_PROVIDER.
const senderFor = (channel) => (channel === 'email' && env.EMAIL_PROVIDER === 'smtp' ? smtpEmailOtp : otpSender);
export const otpProvider = { send: (args) => senderFor(args.channel).send(args) };
/** True when a code on this channel is only printed to the server log (development), not delivered. */
export const otpPrintedOnly = (channel) => senderFor(channel) === consoleOtp;
export const emailProvider = env.EMAIL_PROVIDER === 'smtp' ? smtpEmail : null;
const STORAGE = {
  s3: () =>
    createS3Storage({
      name: 's3',
      endpoint: env.S3_ENDPOINT ?? `https://s3.${env.S3_AWS_REGION}.amazonaws.com`,
      // Custom S3-compatible endpoints are usually path-style only.
      pathStyle: Boolean(env.S3_ENDPOINT),
      bucket: env.S3_BUCKET_NAME,
      region: env.S3_AWS_REGION,
      accessKeyId: env.S3_AWS_ACCESS_KEY,
      secretAccessKey: env.S3_AWS_ACCESS_SECRET_KEY,
      sse: env.S3_SERVER_SIDE_ENCRYPTION,
      kmsKeyId: env.S3_KMS_KEY_ID,
      maxReadBytes: env.STORAGE_MAX_READ_BYTES,
    }),
  r2: () =>
    createS3Storage({
      name: 'r2',
      endpoint: env.R2_ENDPOINT ?? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      pathStyle: true,
      bucket: env.R2_BUCKET_NAME,
      region: 'auto',
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      // R2 encrypts every object at rest itself and rejects the SSE header.
      sse: null,
      publicUrl: env.R2_PUBLIC_URL,
      maxReadBytes: env.STORAGE_MAX_READ_BYTES,
    }),
};
export const storage = STORAGE[env.STORAGE_PROVIDER]();
export const pushProvider = { console: consolePush, fcm: fcmPush }[env.PUSH_PROVIDER] ?? notConfigured('PUSH_PROVIDER', env.PUSH_PROVIDER);
export const moderationProvider = env.MODERATION_PROVIDER === 'manual' ? manualModeration : localModeration;
export const verificationProvider = env.VERIFICATION_PROVIDER === 'manual' ? manualVerification : localVerification;
// `stores` needs the Google Play and App Store adapters and their credentials (not built yet).
const noStores = {
  name: 'none',
  verify: async () => {
    throw badRequest('BILLING_STORE_UNAVAILABLE', 'Store purchases aren’t available');
  },
  subscriptionState: async () => null,
  parseNotification: async () => {
    throw badRequest('BILLING_STORE_UNAVAILABLE', 'Store purchases aren’t available');
  },
  refund: async () => {
    throw badRequest('BILLING_STORE_UNAVAILABLE', 'Store purchases aren’t available');
  },
};
const storeBilling = { dev: devBilling, none: noStores }[env.BILLING_PROVIDER] ?? notConfigured('BILLING_PROVIDER', env.BILLING_PROVIDER);
export const razorpay = env.RAZORPAY_ENABLED ? razorpayBilling : razorpayOff;
const billingFor = (platform) => (platform === 'razorpay' ? razorpay : storeBilling);
export const billingProvider = {
  verify: (args) => billingFor(args.platform).verify(args),
  subscriptionState: (args) => billingFor(args.platform).subscriptionState(args),
  parseNotification: (platform, request) => billingFor(platform).parseNotification(platform, request),
  refund: (args) => billingFor(args.platform).refund(args),
};
export const aiProvider = claudeAi;
export const errorReporter = env.ERROR_REPORTER === 'webhook' ? webhookReporter : logReporter;
/** GIPHY with a key, otherwise the built-in animated emoji. */
export const gifProvider = giphy.enabled() ? giphy : notoEmoji;

// Production must not boot with an adapter that would only fail on first use (e.g. at sign-in).
if (isProd && unimplemented.length) {
  console.error(`Refusing to start: providers selected but not implemented: ${unimplemented.join(', ')}`);
  process.exit(1);
}
