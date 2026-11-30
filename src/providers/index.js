/**
 * Provider registry. Every external dependency sits behind a small interface so a real
 * vendor adapter can replace the dev adapter without touching business logic.
 * Dev adapters (console/local) are rejected at startup in production (see config/env.js).
 *
 *   otp.send({ channel, identifier, code })            -> Promise<void>
 *   storage.createUploadUrl({ key, mimeType, maxBytes }) -> { url, method, headers }
 *   storage.read(key) / storage.write(key, buf) / storage.remove(key)
 *   storage.createDownloadUrl(key, ttlSeconds, { contentType?, fileName? }) -> string
 *   push.send({ userId, tokens, title, body, data })    -> Promise<void>
 *   moderation.checkImage(buffer)                       -> { decision: 'approve'|'review'|'reject', labels }
 *   errorReporter.capture(err, context)                 -> void (never throws)
 *   billing.verify / subscriptionState / parseNotification / refund (see billing/devBilling.js)
 *   verification.submit(case)                           -> { status: 'pending', providerRef } (see verification/)
 *   gifs.enabled() / trending(offset) / search(q, offset) / get(id)   (see gifs/giphy.js)
 *
 * push.send may return { invalidTokens } so uninstalled devices are cleaned up.
 */
import { env, isProd } from '../config/env.js';
import { consoleOtp } from './otp/consoleOtp.js';
import { localStorage } from './storage/localStorage.js';
import { consolePush } from './push/consolePush.js';
import { fcmPush } from './push/fcmPush.js';
import { logReporter } from './errors/logReporter.js';
import { webhookReporter } from './errors/webhookReporter.js';
import { manualModeration } from './moderation/manualModeration.js';
import { manualVerification } from './verification/manualVerification.js';
import { devBilling } from './billing/devBilling.js';

const unimplemented = [];

function notConfigured(name, value) {
  unimplemented.push(`${name}=${value}`);
  return new Proxy({}, {
    get() {
      throw new Error(`${name}=${value} is not implemented yet; add an adapter in src/providers/`);
    },
  });
}

export const otpProvider = env.OTP_PROVIDER === 'console' ? consoleOtp : notConfigured('OTP_PROVIDER', env.OTP_PROVIDER);
export const storage = env.STORAGE_PROVIDER === 'local' ? localStorage : notConfigured('STORAGE_PROVIDER', env.STORAGE_PROVIDER);
export const pushProvider = { console: consolePush, fcm: fcmPush }[env.PUSH_PROVIDER] ?? notConfigured('PUSH_PROVIDER', env.PUSH_PROVIDER);
export const moderationProvider =
  env.MODERATION_PROVIDER === 'manual' ? manualModeration : notConfigured('MODERATION_PROVIDER', env.MODERATION_PROVIDER);
export const verificationProvider =
  env.VERIFICATION_PROVIDER === 'manual' ? manualVerification : notConfigured('VERIFICATION_PROVIDER', env.VERIFICATION_PROVIDER);
// `stores` needs the Google Play and App Store adapters and their credentials (not built yet).
export const billingProvider = env.BILLING_PROVIDER === 'dev' ? devBilling : notConfigured('BILLING_PROVIDER', env.BILLING_PROVIDER);
export const errorReporter = env.ERROR_REPORTER === 'webhook' ? webhookReporter : logReporter;
export { giphy as gifProvider } from './gifs/giphy.js';

// Production must not boot with an adapter that would only fail on first use (e.g. at sign-in).
if (isProd && unimplemented.length) {
  console.error(`Refusing to start: providers selected but not implemented: ${unimplemented.join(', ')}`);
  process.exit(1);
}
