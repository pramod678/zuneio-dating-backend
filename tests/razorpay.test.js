import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { adminAgent, api, onboardedMember, prisma } from './helpers.js';
import { env } from '../src/config/env.js';
import { razorpayBilling } from '../src/providers/billing/razorpayBilling.js';

const V1 = '/api/v1';
const sign = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const tag = Date.now().toString(36);

/** Stands in for Razorpay's REST API: orders, payments, capture and refunds, in memory. */
function fakeRazorpay() {
  const orders = new Map();
  const payments = new Map();
  const refunds = [];
  let seq = 0;
  const request = async (method, path, body) => {
    if (method === 'POST' && path === '/orders') {
      const o = { id: `order_T${tag}${seq++}`, amount: body.amount, currency: body.currency, receipt: body.receipt, notes: body.notes, status: 'created' };
      orders.set(o.id, o);
      return o;
    }
    let m = /^\/orders\/(\w+)$/.exec(path);
    if (method === 'GET' && m) return orders.get(m[1]);
    m = /^\/payments\/(\w+)(\/refund|\/capture)?$/.exec(path);
    if (m && method === 'GET') return payments.get(m[1]);
    if (m?.[2] === '/refund') {
      refunds.push(m[1]);
      Object.assign(payments.get(m[1]), { status: 'refunded', amount_refunded: payments.get(m[1]).amount });
      return { id: `rfnd_${seq++}` };
    }
    if (m?.[2] === '/capture') return Object.assign(payments.get(m[1]), { status: 'captured' });
    throw new Error(`unexpected Razorpay call ${method} ${path}`);
  };
  /** The member pays in checkout: returns what checkout hands the app. */
  const pay = (orderId, { status = 'captured', amount } = {}) => {
    const o = orders.get(orderId);
    const p = { id: `pay_T${tag}${seq++}`, order_id: orderId, amount: amount ?? o.amount, currency: o.currency, status, amount_refunded: 0, created_at: Math.floor(Date.now() / 1000) };
    payments.set(p.id, p);
    return { orderId, paymentId: p.id, signature: sign(env.RAZORPAY_KEY_SECRET, `${orderId}|${p.id}`) };
  };
  return { request, pay, orders, payments, refunds };
}

const token = (c) => `${c.orderId}:${c.paymentId}:${c.signature}`;
const webhook = (body, secret = env.RAZORPAY_WEBHOOK_SECRET) => {
  const raw = JSON.stringify(body);
  return api().post(`${V1}/webhooks/razorpay`).set('content-type', 'application/json').set('x-razorpay-signature', sign(secret, raw)).send(raw);
};

describe('Razorpay checkout (RAZORPAY_ENABLED)', () => {
  const original = razorpayBilling.request;
  const rzp = fakeRazorpay();
  let planSku;
  let packSku;
  before(async () => {
    razorpayBilling.request = rzp.request;
    const admin = await adminAgent('administrator');
    const premium = (await admin.get('/admin/v1/billing/plans').expect(200)).body.data.plans.find((p) => p.key === 'premium');
    planSku = `zuneio.premium.month.${tag}`;
    packSku = `zuneio.boosts.5.${tag}`;

    const noPrice = await admin.post('/admin/v1/billing/products').send({ kind: 'subscription', platform: 'razorpay', storeProductId: planSku, planId: premium.planId, billingPeriod: 'P1M' });
    assert.equal(noPrice.body.error.code, 'BILLING_PRICE_REQUIRED');
    const storePriced = await admin.post('/admin/v1/billing/products').send({ kind: 'subscription', platform: 'google_play', storeProductId: `x.${tag}`, planId: premium.planId, billingPeriod: 'P1M', price: { amountMinor: 100 } });
    assert.equal(storePriced.body.error.code, 'BILLING_PRICE_FROM_STORE');

    const p = (await admin.post('/admin/v1/billing/products').send({ kind: 'subscription', platform: 'razorpay', storeProductId: planSku, planId: premium.planId, billingPeriod: 'P1M', price: { amountMinor: 14900 } }).expect(201)).body.data;
    assert.deepEqual(p.price, { amountMinor: 14900, currency: 'INR' });
    // Price changes apply to new orders.
    await admin.patch(`/admin/v1/billing/products/${p.productId}`).send({ price: { amountMinor: 19900, currency: 'INR' } }).expect(200);
    await admin.post('/admin/v1/billing/products').send({ kind: 'consumable', platform: 'razorpay', storeProductId: packSku, creditType: 'boost', creditQuantity: 5, price: { amountMinor: 29900, currency: 'INR' } }).expect(201);
  });
  after(async () => {
    razorpayBilling.request = original;
    await prisma.tbl_store_product.updateMany({ where: { platform: 'razorpay', store_product_id: { in: [planSku, packSku] } }, data: { is_activated: false } });
  });

  it('the app learns where checkout is offered and sees admin prices', async () => {
    const cfg = (await api().get(`${V1}/config`).expect(200)).body.data;
    assert.deepEqual(cfg.features.razorpay, ['android']);
    const m = await onboardedMember();
    const cat = (await m.api.get(`${V1}/plans?platform=razorpay`).expect(200)).body.data;
    assert.equal(cat.pricesFromStore, false);
    const product = cat.plans.find((x) => x.key === 'premium').products.find((x) => x.productId === planSku);
    assert.deepEqual(product.price, { amountMinor: 19900, currency: 'INR' });
    assert.deepEqual(cat.packs.find((x) => x.productId === packSku).price, { amountMinor: 29900, currency: 'INR' });
  });

  it('a checked payment grants the plan; periods bought early add up; nobody else can claim it', async () => {
    const m = await onboardedMember();
    const other = await onboardedMember();
    const order = (await m.api.post(`${V1}/payments/razorpay/orders`).send({ productId: planSku }).expect(201)).body.data;
    assert.equal(order.keyId, env.RAZORPAY_KEY_ID);
    assert.match(order.prefill.contact, /^\+\d{8,15}$/, 'checkout is filled in with the member’s own phone');
    assert.equal(order.amountMinor, 19900, 'the price comes from the admin console, not the app');
    assert.equal(order.currency, 'INR');
    assert.equal(rzp.orders.get(order.orderId).notes.userId, m.userId);
    await m.api.post(`${V1}/payments/razorpay/orders`).send({ productId: 'zuneio.premium.monthly' }).expect(400);

    const paid = rzp.pay(order.orderId);
    const verify = (who, t) => who.api.post(`${V1}/purchases/verify`).send({ platform: 'razorpay', productId: planSku, purchaseToken: t });
    assert.equal((await verify(m, `${paid.orderId}:${paid.paymentId}:${'0'.repeat(64)}`)).body.error.code, 'BILLING_INVALID_PURCHASE');
    assert.equal((await verify(other, token(paid))).body.error.code, 'BILLING_OWNED_BY_OTHER_ACCOUNT');

    const e = (await verify(m, token(paid)).expect(200)).body.data;
    assert.equal(e.plan.key, 'premium');
    assert.equal(e.subscription.platform, 'razorpay');
    assert.equal(e.subscription.willRenew, false, 'Razorpay periods don’t renew by themselves');
    const days = (d) => Math.round((new Date(d) - Date.now()) / 86_400_000);
    assert.equal(days(e.subscription.expiresAt), 30);
    assert.equal((await verify(m, token(paid)).expect(200)).body.data.recorded, false, 'recorded once');
    const tx = await prisma.tbl_payment_transaction.findFirst({ where: { platform: 'razorpay', store_transaction_id: paid.paymentId } });
    assert.equal(tx.amount_micros, 199_000_000n, '₹199.00');
    assert.equal(tx.currency, 'INR');
    assert.equal(tx.test_purchase, true, 'test keys are marked as test purchases');

    // A second month bought now starts when the first ends.
    const again = rzp.pay((await m.api.post(`${V1}/payments/razorpay/orders`).send({ productId: planSku }).expect(201)).body.data.orderId);
    await verify(m, token(again)).expect(200);
    const latest = await prisma.tbl_user_subscription.findFirst({ where: { platform: 'razorpay', original_transaction_id: again.paymentId } });
    assert.equal(days(latest.expires_at), 60);

    // A payment for less than the order, or not finished, grants nothing.
    const short = rzp.pay((await m.api.post(`${V1}/payments/razorpay/orders`).send({ productId: planSku }).expect(201)).body.data.orderId, { amount: 100 });
    assert.equal((await verify(m, token(short))).body.error.code, 'BILLING_INVALID_PURCHASE');
    const pending = rzp.pay((await m.api.post(`${V1}/payments/razorpay/orders`).send({ productId: planSku }).expect(201)).body.data.orderId, { status: 'created' });
    assert.equal((await verify(m, token(pending))).body.error.code, 'BILLING_PAYMENT_PENDING');
  });

  it('signed webhooks record payments the app never confirmed, and full refunds end them', async () => {
    const m = await onboardedMember();
    const order = (await m.api.post(`${V1}/payments/razorpay/orders`).send({ productId: packSku }).expect(201)).body.data;
    const paid = rzp.pay(order.orderId);
    const captured = { event: 'payment.captured', payload: { payment: { entity: rzp.payments.get(paid.paymentId) } } };

    assert.equal((await webhook(captured, 'wrong-secret-wrong')).status, 401);
    assert.equal((await webhook(captured).expect(200)).body.data.applied, true);
    assert.equal((await webhook(captured).expect(200)).body.data.applied, false, 'a repeated webhook is recorded once');
    let e = (await m.api.get(`${V1}/me/entitlements`).expect(200)).body.data;
    assert.equal(e.credits.boost, 5);
    assert.equal((await webhook({ event: 'payment.failed', payload: {} }).expect(200)).body.data.applied, false, 'other events are acknowledged');

    // Partial refunds keep what was bought; a full refund takes it back.
    const p = rzp.payments.get(paid.paymentId);
    await webhook({ event: 'refund.processed', payload: { payment: { entity: { ...p, amount_refunded: 100 } } } }).expect(200);
    assert.equal((await m.api.get(`${V1}/me/entitlements`).expect(200)).body.data.credits.boost, 5);
    await webhook({ event: 'refund.processed', payload: { payment: { entity: { ...p, status: 'refunded', amount_refunded: p.amount } } } }).expect(200);
    e = (await m.api.get(`${V1}/me/entitlements`).expect(200)).body.data;
    assert.equal(e.credits.boost, 0);
    const tx = await prisma.tbl_payment_transaction.findFirst({ where: { platform: 'razorpay', store_transaction_id: paid.paymentId } });
    assert.equal(tx.status, 'refunded');
  });

  it('finance refunds go back through Razorpay', async () => {
    const m = await onboardedMember();
    const paid = rzp.pay((await m.api.post(`${V1}/payments/razorpay/orders`).send({ productId: planSku }).expect(201)).body.data.orderId);
    await m.api.post(`${V1}/purchases/verify`).send({ platform: 'razorpay', productId: planSku, purchaseToken: token(paid) }).expect(200);
    const tx = await prisma.tbl_payment_transaction.findFirst({ where: { platform: 'razorpay', store_transaction_id: paid.paymentId } });
    const fin = await adminAgent('finance_operator');
    const fin2 = await adminAgent('finance_operator');
    const req = (await fin.post('/admin/v1/refunds').send({ transactionId: tx.transaction_id.toString(), reason: 'Paid by mistake, member asked within a day.' }).expect(201)).body.data;
    const first = await fin.post(`/admin/v1/refunds/${req.refundId}/decision`).send({ approve: true });
    if (first.status !== 200) await fin2.post(`/admin/v1/refunds/${req.refundId}/decision`).send({ approve: true }).expect(200);
    assert.deepEqual(rzp.refunds.slice(-1), [paid.paymentId]);
    const e = (await m.api.get(`${V1}/me/entitlements`).expect(200)).body.data;
    assert.equal(e.plan.key, 'free');
  });
});
