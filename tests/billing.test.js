import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { adminAgent, api, onboardedMember, prisma } from './helpers.js';
import { env } from '../src/config/env.js';
import { devPurchaseToken } from '../src/providers/billing/devBilling.js';
import { reconcileSubscriptions } from '../src/modules/billing/billing.service.js';

const buy = (m, productId, token = devPurchaseToken(productId)) => m.api.post('/api/v1/purchases/verify').send({ platform: 'dev', productId, purchaseToken: token });
const storeEvent = (body) => api().post('/api/v1/webhooks/dev').set('x-dev-billing-key', env.MEDIA_URL_SECRET).send(body);
const SPOT = { latitude: 15.4909, longitude: 73.8278 }; // Panaji

describe('Subscriptions and boosts (FR-MON-01..05)', () => {
  it('lists plans from admin configuration, with prices left to the store', async () => {
    const m = await onboardedMember();
    const cat = (await m.api.get('/api/v1/plans?platform=google_play').expect(200)).body.data;
    assert.equal(cat.pricesFromStore, true);
    assert.deepEqual(cat.plans.map((p) => p.key), ['premium', 'gold']);
    assert.ok(cat.plans[0].products.every((x) => x.platform === 'google_play'));
    assert.ok(cat.packs.some((x) => x.creditType === 'boost'));
  });

  it('grants nothing until the store confirms the purchase; then limits and features follow the plan', async () => {
    const m = await onboardedMember({ location: SPOT });
    const free = (await m.api.get('/api/v1/me/entitlements').expect(200)).body.data;
    assert.equal(free.plan.key, 'free');
    assert.equal(free.limits.dailyLikes, 50);
    assert.equal((await m.api.get('/api/v1/discovery/likes-received').expect(200)).body.data.canSeeList, false);
    assert.equal((await m.api.post('/api/v1/discovery/rewind').send()).body.error.code, 'BILLING_UPGRADE_REQUIRED');

    const fake = await buy(m, 'zuneio.premium.monthly', 'client-says-it-paid-trust-me');
    assert.equal(fake.body.error.code, 'BILLING_INVALID_PURCHASE');
    const wrongProduct = await buy(m, 'zuneio.gold.monthly', devPurchaseToken('zuneio.premium.monthly'));
    assert.equal(wrongProduct.body.error.code, 'BILLING_INVALID_PURCHASE');
    assert.equal((await m.api.get('/api/v1/me/entitlements')).body.data.plan.key, 'free');

    const token = devPurchaseToken('zuneio.premium.monthly');
    const paid = (await buy(m, 'zuneio.premium.monthly', token).expect(200)).body.data;
    assert.equal(paid.recorded, true);
    assert.equal(paid.plan.key, 'premium');
    assert.equal(paid.limits.dailyLikes, 200);
    assert.equal(paid.features.seeWhoLiked, true);
    assert.equal(paid.subscription.willRenew, true);
    // Same purchase again (app retry) is recorded once.
    assert.equal((await buy(m, 'zuneio.premium.monthly', token).expect(200)).body.data.recorded, false);
    assert.equal(await prisma.tbl_payment_transaction.count({ where: { user_id: BigInt(m.userId) } }), 1);

    // Someone else can't take over the purchase.
    const other = await onboardedMember();
    assert.equal((await buy(other, 'zuneio.premium.monthly', token)).body.error.code, 'BILLING_OWNED_BY_OTHER_ACCOUNT');
    const restored = (await other.api.post('/api/v1/purchases/restore').send({ platform: 'dev', purchases: [{ productId: 'zuneio.premium.monthly', purchaseToken: token }] }).expect(200)).body.data;
    assert.equal(restored.results[0].restored, false);
    assert.equal(restored.plan.key, 'free');

    // See who liked you and rewind now work.
    const fan = await onboardedMember({ location: SPOT });
    await fan.api.post('/api/v1/discovery/action').send({ targetUserId: m.userId, action: 'like' }).expect(200);
    const liked = (await m.api.get('/api/v1/discovery/likes-received').expect(200)).body.data;
    assert.equal(liked.canSeeList, true);
    assert.ok(liked.items.some((p) => p.userId === fan.userId));
    const passMe = await onboardedMember({ location: SPOT });
    await m.api.post('/api/v1/discovery/action').send({ targetUserId: passMe.userId, action: 'pass' }).expect(200);
    const back = (await m.api.post('/api/v1/discovery/rewind').send().expect(200)).body.data;
    assert.equal(back.profile.userId, passMe.userId);
  });

  it('store notifications renew, cancel, refund and expire; reconciliation catches what was missed', async () => {
    const m = await onboardedMember();
    const token = devPurchaseToken('zuneio.gold.monthly');
    const paid = (await buy(m, 'zuneio.gold.monthly', token).expect(200)).body.data;
    assert.equal(paid.plan.key, 'gold');
    assert.equal(paid.credits.boost, 1, 'Gold includes a monthly boost');
    const sub = await prisma.tbl_user_subscription.findFirst({ where: { user_id: BigInt(m.userId) } });
    const orig = sub.original_transaction_id;

    assert.equal((await api().post('/api/v1/webhooks/dev').set('x-dev-billing-key', 'x'.repeat(40)).send({ originalTransactionId: orig, event: 'cancelled' })).status, 401);
    await storeEvent({ originalTransactionId: orig, event: 'cancelled' }).expect(200);
    let e = (await m.api.get('/api/v1/me/entitlements')).body.data;
    assert.equal(e.subscription.willRenew, false);
    assert.equal(e.plan.key, 'gold', 'benefits last until the paid period ends');

    const nextExpiry = new Date(Date.now() + 60 * 86_400_000).toISOString();
    await storeEvent({ originalTransactionId: orig, storeTransactionId: `renew-${orig}`, event: 'renewed', expiresAt: nextExpiry }).expect(200);
    await storeEvent({ originalTransactionId: orig, storeTransactionId: `renew-${orig}`, event: 'renewed', expiresAt: nextExpiry }).expect(200);
    assert.equal(await prisma.tbl_payment_transaction.count({ where: { subscription_id: sub.subscription_id } }), 2, 'a repeated notification is recorded once');

    await storeEvent({ originalTransactionId: orig, event: 'grace' }).expect(200);
    e = (await m.api.get('/api/v1/me/entitlements')).body.data;
    assert.equal(e.subscription.status, 'grace_period');
    assert.equal(e.plan.key, 'gold', 'benefits continue during the grace period');

    await storeEvent({ originalTransactionId: orig, event: 'revoked' }).expect(200);
    e = (await m.api.get('/api/v1/me/entitlements')).body.data;
    assert.equal(e.plan.key, 'free');

    // A lapsed subscription the store never told us about is expired by reconciliation.
    const p2 = await onboardedMember();
    await buy(p2, 'zuneio.premium.monthly').expect(200);
    await prisma.tbl_user_subscription.updateMany({ where: { user_id: BigInt(p2.userId) }, data: { expires_at: new Date(Date.now() - 1000) } });
    const r = await reconcileSubscriptions();
    assert.ok(r.changed >= 1);
    assert.equal((await prisma.tbl_user_subscription.findFirst({ where: { user_id: BigInt(p2.userId) } })).status, 'expired');
  });

  it('Super Likes use the daily allowance first, then credits; boosts use a credit for a limited time', async () => {
    const m = await onboardedMember({ location: SPOT });
    const targets = [];
    for (let i = 0; i < 3; i++) targets.push(await onboardedMember({ location: SPOT }));
    await m.api.post('/api/v1/discovery/action').send({ targetUserId: targets[0].userId, action: 'super_like' }).expect(200);
    const out = await m.api.post('/api/v1/discovery/action').send({ targetUserId: targets[1].userId, action: 'super_like' });
    assert.equal(out.body.error.code, 'DISC_SUPERLIKE_QUOTA_EXCEEDED');

    await buy(m, 'zuneio.superlike.5').expect(200);
    const q = (await m.api.get('/api/v1/discovery').expect(200)).body.data.quota;
    assert.equal(q.superLikeCredits, 5);
    await m.api.post('/api/v1/discovery/action').send({ targetUserId: targets[1].userId, action: 'super_like' }).expect(200);
    assert.equal((await m.api.get('/api/v1/me/entitlements')).body.data.credits.superLike, 4);
    // Consumables are not restorable onto the account again.
    const purchases = (await m.api.get('/api/v1/me/purchases').expect(200)).body.data;
    assert.equal(purchases[0].product, '5 Super Likes');

    assert.equal((await m.api.post('/api/v1/me/boosts').send()).body.error.code, 'BILLING_NO_CREDITS');
    await buy(m, 'zuneio.boost.1').expect(200);
    const boost = (await m.api.post('/api/v1/me/boosts').send().expect(201)).body.data;
    assert.ok(new Date(boost.endsAt) - Date.now() <= 30 * 60_000 + 1000);
    assert.equal((await m.api.post('/api/v1/me/boosts').send()).body.error.code, 'BILLING_BOOST_ACTIVE');
    assert.ok((await m.api.get('/api/v1/me/entitlements')).body.data.activeBoost);
  });

  it('incognito (Gold) hides the member from people they haven’t liked, and ends with the subscription', async () => {
    const g = await onboardedMember({ location: SPOT });
    const liked = await onboardedMember({ location: SPOT });
    const stranger = await onboardedMember({ location: SPOT });
    assert.equal((await g.api.put('/api/v1/me/incognito').send({ enabled: true })).body.error.code, 'BILLING_UPGRADE_REQUIRED');
    const token = devPurchaseToken('zuneio.gold.monthly');
    await buy(g, 'zuneio.gold.monthly', token).expect(200);
    await g.api.put('/api/v1/me/incognito').send({ enabled: true }).expect(200);
    await g.api.post('/api/v1/discovery/action').send({ targetUserId: liked.userId, action: 'like' }).expect(200);

    const seenBy = async (viewer) => (await viewer.api.get('/api/v1/discovery').expect(200)).body.data.items.some((p) => p.userId === g.userId);
    assert.equal(await seenBy(stranger), false);
    assert.equal(await seenBy(liked), true);

    const sub = await prisma.tbl_user_subscription.findFirst({ where: { user_id: BigInt(g.userId) } });
    await storeEvent({ originalTransactionId: sub.original_transaction_id, event: 'expired' }).expect(200);
    assert.equal((await g.api.get('/api/v1/me/entitlements')).body.data.incognito, false);
  });

  it('finance staff see transactions; refunds over the threshold need a second approver', async () => {
    const m = await onboardedMember();
    const token = devPurchaseToken('zuneio.premium.monthly');
    await buy(m, 'zuneio.premium.monthly', token).expect(200);
    const tx = await prisma.tbl_payment_transaction.findFirst({ where: { user_id: BigInt(m.userId) } });

    const mod = await adminAgent('moderator');
    assert.equal((await mod.get('/admin/v1/finance/transactions')).status, 403);
    const fin = await adminAgent('finance_operator');
    const list = (await fin.get(`/admin/v1/finance/transactions?userId=${m.userId}`).expect(200)).body.data;
    assert.equal(list.items[0].test, true);
    const member = (await fin.get(`/admin/v1/finance/members/${m.userId}`).expect(200)).body.data;
    assert.equal(member.entitlements.plan.key, 'premium');
    assert.equal((await fin.get('/admin/v1/billing/plans')).status, 403, 'finance can’t change plans');

    const req = (await fin.post('/admin/v1/refunds').send({ transactionId: tx.transaction_id.toString(), reason: 'Charged twice according to the member.' }).expect(201)).body.data;
    // No amount from the dev store, so a second approver is required.
    assert.equal((await fin.post(`/admin/v1/refunds/${req.refundId}/decision`).send({ approve: true })).body.error.code, 'BILLING_FOUR_EYES');
    const fin2 = await adminAgent('finance_operator');
    await fin2.post(`/admin/v1/refunds/${req.refundId}/decision`).send({ approve: true, note: 'Duplicate charge confirmed.' }).expect(200);
    assert.equal((await prisma.tbl_payment_transaction.findUnique({ where: { transaction_id: tx.transaction_id } })).status, 'refunded');
    assert.equal((await m.api.get('/api/v1/me/entitlements')).body.data.plan.key, 'free');
    assert.ok(await prisma.tbl_audit_log.findFirst({ where: { action: 'billing.refund_approved', object_id: req.refundId } }));
  });

  it('administrators configure plans and map store products', async () => {
    const admin = await adminAgent('administrator');
    const cfg = (await admin.get('/admin/v1/billing/plans').expect(200)).body.data;
    const premium = cfg.plans.find((p) => p.key === 'premium');
    await admin.patch(`/admin/v1/billing/plans/${premium.planId}`).send({ benefits: { dailyLikes: 250 } }).expect(200);
    const updated = (await admin.get('/admin/v1/billing/plans').expect(200)).body.data.plans.find((p) => p.key === 'premium');
    assert.equal(updated.benefits.dailyLikes, 250);
    assert.equal(updated.benefits.seeWhoLiked, true, 'other benefits are kept');
    const dup = await admin.post('/admin/v1/billing/products').send({ kind: 'subscription', platform: 'google_play', storeProductId: 'zuneio.premium.monthly', planId: premium.planId, billingPeriod: 'P1M' });
    assert.equal(dup.status, 409);
    await admin.post('/admin/v1/billing/products').send({ kind: 'subscription', platform: 'google_play', storeProductId: 'zuneio.premium.yearly', planId: premium.planId, billingPeriod: 'P1Y' }).expect(201);
    await admin.patch(`/admin/v1/billing/plans/${premium.planId}`).send({ benefits: { dailyLikes: 200 } }).expect(200);
  });
});
