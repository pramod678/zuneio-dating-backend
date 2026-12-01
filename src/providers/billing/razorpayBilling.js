import crypto from 'node:crypto';
import { AppError, badRequest, unauthorized } from '../../common/errors.js';
import { env } from '../../config/env.js';

/**
 * Razorpay checkout (RAZORPAY_ENABLED), behind the billing provider interface (see devBilling.js) for
 * platform `razorpay`. Prices are set per product in the admin console; the server creates an order for
 * that amount, the member pays in Razorpay's checkout, and nothing is granted until the server has
 * checked the checkout signature and fetched the payment from Razorpay (captured, same order, same
 * amount). Each payment buys one billing period: nothing renews by itself.
 *
 *   purchaseToken = "<order_id>:<payment_id>:<signature>"   (what checkout returns to the app)
 *
 * The REST API is called directly (Basic auth with the key ID and secret); `request` can be replaced in tests.
 */

const API = 'https://api.razorpay.com/v1';
const PERIOD_DAYS = { P1W: 7, P1M: 30, P3M: 91, P6M: 182, P1Y: 365 };
const DAY = 86_400_000;

const hmacHex = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const sameHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && /^[0-9a-f]+$/i.test(a) && crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

/** Smallest-unit digits for a currency (2 for INR and USD, 0 for JPY). */
export function minorDigits(currency) {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits;
  } catch {
    return 2;
  }
}

const unavailable = () => new AppError(503, 'BILLING_PAYMENTS_UNAVAILABLE', 'Payments aren’t available right now. Please try again later.');

export const razorpayBilling = {
  name: 'razorpay',
  enabled: () => env.RAZORPAY_ENABLED,
  keyId: () => env.RAZORPAY_KEY_ID,
  testMode: () => Boolean(env.RAZORPAY_KEY_ID?.startsWith('rzp_test_')),

  /** One Razorpay API call. Throws an AppError the member can read; Razorpay's own message is logged, not shown. */
  async request(method, path, body) {
    if (!env.RAZORPAY_ENABLED) throw unavailable();
    let res;
    try {
      res = await fetch(`${API}${path}`, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64')}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw unavailable();
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new AppError(res.status >= 500 ? 503 : 502, 'BILLING_PROVIDER_ERROR', 'The payment service didn’t accept this. Please try again.');
      err.cause = data?.error?.description ?? `HTTP ${res.status}`;
      throw err;
    }
    return data;
  },

  createOrder({ amountMinor, currency, receipt, notes }) {
    return this.request('POST', '/orders', { amount: amountMinor, currency, receipt, notes, payment_capture: 1 });
  },

  checkoutSignature: (orderId, paymentId) => hmacHex(env.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`),
  validCheckoutSignature(orderId, paymentId, signature) {
    return Boolean(env.RAZORPAY_KEY_SECRET) && sameHex(signature, this.checkoutSignature(orderId, paymentId));
  },
  validWebhookSignature(rawBody, signature) {
    return Boolean(env.RAZORPAY_WEBHOOK_SECRET && rawBody) && sameHex(String(signature ?? ''), hmacHex(env.RAZORPAY_WEBHOOK_SECRET, rawBody));
  },

  async verify({ platform, storeProductId, purchaseToken, billingPeriod }) {
    const [orderId, paymentId, signature] = String(purchaseToken).split(':');
    if (platform !== 'razorpay' || !/^order_\w+$/.test(orderId ?? '') || !/^pay_\w+$/.test(paymentId ?? '') || !this.validCheckoutSignature(orderId, paymentId, signature)) {
      throw badRequest('BILLING_INVALID_PURCHASE', 'We couldn’t confirm this payment');
    }
    const [order, payment] = await Promise.all([this.request('GET', `/orders/${orderId}`), this.request('GET', `/payments/${paymentId}`)]);
    if (payment.order_id !== orderId || order.notes?.storeProductId !== storeProductId || payment.amount !== order.amount || payment.currency !== order.currency) {
      throw badRequest('BILLING_INVALID_PURCHASE', 'We couldn’t confirm this payment');
    }
    let status = payment.status;
    if (status === 'authorized') status = (await this.request('POST', `/payments/${paymentId}/capture`, { amount: payment.amount, currency: payment.currency })).status;
    if (status === 'refunded') return this.result(order, payment, billingPeriod, 'refunded');
    if (status !== 'captured') throw badRequest('BILLING_PAYMENT_PENDING', 'Your payment hasn’t completed yet. If money was taken, it will be added in a few minutes.');
    return this.result(order, payment, billingPeriod, 'active');
  },

  result(order, payment, billingPeriod, status) {
    const purchasedAt = new Date((payment.created_at ?? Date.now() / 1000) * 1000);
    const days = billingPeriod ? (PERIOD_DAYS[billingPeriod] ?? 30) : null;
    return {
      storeTransactionId: payment.id,
      // One payment = one period, so the payment is also the subscription's reference.
      originalTransactionId: payment.id,
      purchasedAt,
      expiresAt: days ? new Date(purchasedAt.getTime() + days * DAY) : null,
      willRenew: false,
      status,
      amountMicros: BigInt(payment.amount) * 10n ** BigInt(6 - minorDigits(payment.currency)),
      currency: payment.currency,
      testPurchase: this.testMode(),
      // Set when the order was created: the member it was made for.
      accountRef: order.notes?.userId ?? null,
    };
  },

  /** Nothing renews: once a period ends, the plan has ended. */
  async subscriptionState() {
    return null;
  },

  /**
   * Webhook (Razorpay Dashboard → Webhooks: payment.captured, refund.processed). Returns
   *   { event: 'paid', orderId, paymentId }  — fulfil the order if the app never confirmed it
   *   { event: 'refunded', originalTransactionId, storeTransactionId }
   *   { event: null }                         — anything else (acknowledged, ignored)
   */
  async parseNotification(platform, { headers, rawBody, body }) {
    if (!this.validWebhookSignature(rawBody, headers['x-razorpay-signature'])) throw unauthorized('BILLING_BAD_SIGNATURE', 'Notification signature invalid');
    const payment = body?.payload?.payment?.entity;
    if (body?.event === 'payment.captured' && payment?.order_id) return { event: 'paid', orderId: payment.order_id, paymentId: payment.id };
    // Only a full refund ends what was bought; a partial one is a goodwill gesture.
    if (body?.event === 'refund.processed' && payment?.id && (payment.status === 'refunded' || payment.amount_refunded >= payment.amount)) {
      return { event: 'refunded', originalTransactionId: payment.id, storeTransactionId: payment.id };
    }
    return { event: null };
  },

  async refund({ storeTransactionId }) {
    await this.request('POST', `/payments/${storeTransactionId}/refund`, {});
  },
};

/** When Razorpay is off, its platform is refused like an unknown store. */
export const razorpayOff = {
  name: 'razorpay-off',
  verify: async () => {
    throw unavailable();
  },
  subscriptionState: async () => null,
  parseNotification: async () => {
    throw unavailable();
  },
  refund: async () => {
    throw unavailable();
  },
};
