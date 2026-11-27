import crypto from 'node:crypto';
import { badRequest, unauthorized } from '../../common/errors.js';
import { env } from '../../config/env.js';

/**
 * Billing provider interface (FR-MON-02/03):
 *
 *   billing.verify({ platform, storeProductId, purchaseToken })
 *     -> { storeTransactionId, originalTransactionId, purchasedAt, expiresAt, willRenew, status,
 *          amountMicros, currency, testPurchase }        (status: active | grace_period | on_hold | expired | refunded | revoked)
 *   billing.subscriptionState({ platform, storeProductId, originalTransactionId })
 *     -> { status, expiresAt, willRenew, graceUntil } | null   (null = the store has nothing newer)
 *   billing.parseNotification(platform, { headers, body })
 *     -> { originalTransactionId, storeTransactionId?, event, expiresAt?, graceUntil? }   (signature checked)
 *   billing.refund({ platform, storeTransactionId }) -> void, or throws if the store doesn't allow it
 *
 * The real adapter ("stores") calls the Google Play Developer API and the App Store Server API with
 * credentials from the environment. `dev` accepts only tokens it can recognise, made by the debug
 * app or tests, and is refused at startup in production: no purchase is ever simulated in production.
 */

const PERIOD_DAYS = { P1W: 7, P1M: 30, P3M: 91, P6M: 182, P1Y: 365 };

/** `dev:<storeProductId>:<nonce>` */
export const devPurchaseToken = (storeProductId) => `dev:${storeProductId}:${crypto.randomUUID()}`;

export const devBilling = {
  name: 'dev',
  async verify({ platform, storeProductId, purchaseToken, billingPeriod }) {
    const [prefix, product, nonce] = String(purchaseToken).split(':');
    if (platform !== 'dev' || prefix !== 'dev' || product !== storeProductId || !nonce) {
      throw badRequest('BILLING_INVALID_PURCHASE', 'We couldn’t confirm this purchase with the store');
    }
    const now = new Date();
    const days = billingPeriod ? (PERIOD_DAYS[billingPeriod] ?? 30) : null;
    return {
      storeTransactionId: `dev-tx-${nonce}`,
      originalTransactionId: `dev-orig-${nonce}`,
      purchasedAt: now,
      expiresAt: days ? new Date(now.getTime() + days * 86_400_000) : null,
      willRenew: Boolean(days),
      status: 'active',
      amountMicros: null,
      currency: null,
      testPurchase: true,
    };
  },
  async subscriptionState() {
    return null;
  },
  async parseNotification(platform, { headers, body }) {
    if (platform !== 'dev') throw badRequest('BILLING_UNKNOWN_PLATFORM', 'Unknown store');
    // Stand-in for the stores' signed notifications: a shared key known only to the server.
    const key = String(headers['x-dev-billing-key'] ?? '');
    const expected = env.MEDIA_URL_SECRET;
    if (key.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(expected))) throw unauthorized('BILLING_BAD_SIGNATURE', 'Notification signature invalid');
    return {
      originalTransactionId: body.originalTransactionId,
      storeTransactionId: body.storeTransactionId,
      event: body.event,
      expiresAt: body.expiresAt ? new Date(body.expiresAt) : undefined,
      graceUntil: body.graceUntil ? new Date(body.graceUntil) : undefined,
    };
  },
  async refund() {},
};
