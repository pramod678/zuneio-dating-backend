import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import { badRequest } from '../../common/errors.js';
import { billingProvider } from '../../providers/index.js';
import { boostSchedule, cancelBoost, scheduleBoost } from './boostSchedule.service.js';
import * as billing from './billing.service.js';

/** Plans, purchases and entitlements for members (FR-MON-01..05). */
export const billingRouter = Router();

const platform = z.enum(['google_play', 'app_store', 'dev', 'razorpay']);
const purchase = z.object({ productId: z.string().min(1).max(200), purchaseToken: z.string().min(8).max(4096) });

billingRouter.get('/plans', async (req, res) => {
  const p = req.query.platform ? parse(platform, req.query.platform) : undefined;
  ok(res, await billing.memberCatalogue(p));
});

/** The app sends what the store returned; nothing is granted until the store confirms it here. */
billingRouter.post('/purchases/verify', async (req, res) => {
  const b = parse(purchase.extend({ platform }), req.body);
  const r = await billing.verifyPurchase(req.user, b, req);
  ok(res, { recorded: r.recorded, ...(await billing.memberBilling(req.user.user_id)) });
});

billingRouter.post('/purchases/restore', async (req, res) => {
  const b = parse(z.object({ platform, purchases: z.array(purchase).max(50) }), req.body);
  const results = await billing.restorePurchases(req.user, b, req);
  ok(res, { results, ...(await billing.memberBilling(req.user.user_id)) });
});

/** Razorpay: the order the app opens checkout with. The app then sends what checkout returned to /purchases/verify. */
billingRouter.post('/payments/razorpay/orders', async (req, res) => {
  const { productId } = parse(z.object({ productId: z.string().min(1).max(200) }), req.body);
  ok(res, await billing.createRazorpayOrder(req.user, productId), 201);
});

billingRouter.get('/me/entitlements', async (req, res) => {
  ok(res, await billing.memberBilling(req.user.user_id));
});

billingRouter.get('/me/purchases', async (req, res) => {
  ok(res, await billing.purchaseHistory(req.user.user_id));
});

billingRouter.post('/me/boosts', async (req, res) => {
  ok(res, await billing.startBoost(req.user, req), 201);
});

/** Boosts to start later, with suggested times in the member's own time zone. */
billingRouter.get('/me/boosts/schedule', async (req, res) => {
  const { utcOffsetMinutes } = parse(z.object({ utcOffsetMinutes: z.coerce.number().int().min(-840).max(840).optional() }), req.query);
  ok(res, await boostSchedule(req.user.user_id, utcOffsetMinutes));
});

billingRouter.post('/me/boosts/schedule', async (req, res) => {
  const { startAt } = parse(z.object({ startAt: z.coerce.date() }).strict(), req.body);
  ok(res, await scheduleBoost(req.user, startAt), 201);
});

billingRouter.delete('/me/boosts/schedule/:id', async (req, res) => {
  ok(res, await cancelBoost(req.user.user_id, parse(idParam, req.params.id)));
});

billingRouter.put('/me/incognito', async (req, res) => {
  const { enabled } = parse(z.object({ enabled: z.boolean() }), req.body);
  ok(res, await billing.setIncognito(req.user, enabled));
});

/**
 * Store server notifications (FR-MON-03): renewals, cancellations, grace periods, refunds and
 * revocations. The provider checks the signature before anything is applied.
 */
export async function storeWebhook(req, res) {
  const p = parse(platform, req.params.platform);
  // rawBody: the exact bytes, for providers that sign them (Razorpay); see app.js.
  const event = await billingProvider.parseNotification(p, { headers: req.headers, rawBody: req.rawBody, body: req.body ?? {} });
  if (p === 'razorpay') {
    // Razorpay sends every event the webhook subscribes to; acknowledge the ones Zuneio doesn't use.
    if (event.event === 'paid') return ok(res, await billing.fulfilRazorpayPayment(event.orderId, event.paymentId));
    if (!event.event) return ok(res, { applied: false });
  }
  if (!event?.event) throw badRequest('BILLING_UNKNOWN_EVENT', 'Unknown event');
  ok(res, await billing.applyStoreEvent(p, event));
}
