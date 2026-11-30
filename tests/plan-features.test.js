import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { adminAgent, matchedPair, prisma } from './helpers.js';
import { devPurchaseToken } from '../src/providers/billing/devBilling.js';
import { FEATURE_KEYS } from '../src/modules/billing/billing.service.js';
import { gifProvider } from '../src/providers/index.js';

const V1 = '/api/v1';
const CHAT = ['voiceCalls', 'videoCalls', 'chatPhotos', 'voiceMessages', 'gifs', 'reactions', 'replies', 'readReceipts'];
let seq = 0;
const cid = () => `plan-test-${Date.now()}-${seq++}`;

describe('Plan-based calls and chat features (admin Plans)', () => {
  const original = { key: gifProvider.key, fetchJson: gifProvider.fetchJson };
  let restoreFree = async () => {};
  after(async () => {
    Object.assign(gifProvider, original);
    await restoreFree();
  });

  it('the Free plan is editable for features only, and can’t be sold or switched off', async () => {
    const admin = await adminAgent('administrator');
    const cfg = (await admin.get('/admin/v1/billing/plans').expect(200)).body.data;
    assert.deepEqual(cfg.featureKeys, FEATURE_KEYS);
    for (const k of CHAT) assert.ok(cfg.featureKeys.includes(k), k);
    const free = cfg.plans.find((p) => p.key === 'free');
    assert.equal(free.isFree, true);
    assert.equal(free.tier, 0);
    for (const k of CHAT) assert.equal(free.benefits[k], true, `${k} is free to start with`);
    assert.equal(free.benefits.seeWhoLiked, false);
    assert.ok(cfg.plans.filter((p) => !p.isFree).every((p) => CHAT.every((k) => p.benefits[k])), 'paid plans include them too');

    assert.equal((await admin.patch(`/admin/v1/billing/plans/${free.planId}`).send({ tier: 3 }).expect(400)).body.error.code, 'BILLING_FREE_PLAN');
    assert.equal((await admin.patch(`/admin/v1/billing/plans/${free.planId}`).send({ active: false }).expect(400)).body.error.code, 'BILLING_FREE_PLAN');
    const sold = await admin.post('/admin/v1/billing/products').send({ kind: 'subscription', platform: 'dev', storeProductId: 'zuneio.free.monthly', planId: free.planId, billingPeriod: 'P1M' });
    assert.equal(sold.body.error.code, 'BILLING_FREE_PLAN');
    await admin.post('/admin/v1/billing/plans').send({ key: 'free', name: 'Free again', tier: 1, benefits: {} }).expect(409);
    // Likes for free members live in Settings, so the Free plan ignores them.
    const renamed = (await admin.patch(`/admin/v1/billing/plans/${free.planId}`).send({ name: 'Free', benefits: { dailyLikes: 999 } }).expect(200)).body.data;
    assert.equal(renamed.benefits.dailyLikes, null);
  });

  it('features moved off the Free plan need a paid plan; subscribers keep them', async () => {
    const admin = await adminAgent('administrator');
    const free = (await admin.get('/admin/v1/billing/plans').expect(200)).body.data.plans.find((p) => p.key === 'free');
    restoreFree = async () => {
      await prisma.tbl_subscription_plan.update({ where: { plan_id: BigInt(free.planId) }, data: { entitlements: free.benefits } });
    };
    await admin.patch(`/admin/v1/billing/plans/${free.planId}`).send({ benefits: Object.fromEntries(CHAT.map((k) => [k, false])) }).expect(200);

    gifProvider.key = 'test-giphy-key-0123456789';
    gifProvider.fetchJson = async () => ({
      data: { id: 'abc', title: 'hi', rating: 'g', images: { fixed_width: { url: 'https://media.giphy.com/media/abc/200w.gif', width: '200', height: '150' } } },
    });

    const { a, b, conversationId } = await matchedPair();
    const ent = (await a.api.get(`${V1}/me/entitlements`).expect(200)).body.data;
    for (const k of CHAT) assert.equal(ent.features[k], false, k);
    const plans = (await a.api.get(`${V1}/plans?platform=dev`).expect(200)).body.data;
    assert.equal(plans.free.features.voiceCalls, false);
    assert.ok(!plans.plans.some((p) => p.key === 'free'), 'the Free plan is never for sale');

    const upgrade = (res) => {
      assert.equal(res.status, 403, JSON.stringify(res.body));
      assert.equal(res.body.error.code, 'BILLING_UPGRADE_REQUIRED');
      assert.ok(CHAT.includes(res.body.error.details.feature), 'names the feature');
      return res.body.error.message;
    };
    const hello = (await b.api.post(`${V1}/conversations/${conversationId}/messages`).send({ body: 'Hello!', clientMessageId: cid() }).expect(201)).body.data.message;
    assert.match(upgrade(await a.api.post(`${V1}/calls`).send({ conversationId, media: 'audio' })), /Voice calls/);
    assert.match(upgrade(await a.api.post(`${V1}/calls`).send({ conversationId, media: 'video' })), /Video calls/);
    assert.match(upgrade(await a.api.post(`${V1}/conversations/${conversationId}/attachments`).send({ kind: 'photo', mimeType: 'image/jpeg', sizeBytes: 1000 })), /photos/);
    assert.match(upgrade(await a.api.post(`${V1}/conversations/${conversationId}/attachments`).send({ kind: 'voice', mimeType: 'audio/mp4', sizeBytes: 1000, durationMs: 2000 })), /Voice messages/);
    upgrade(await a.api.get(`${V1}/gifs`));
    upgrade(await a.api.post(`${V1}/conversations/${conversationId}/messages`).send({ gifId: 'abc', clientMessageId: cid() }));
    upgrade(await a.api.put(`${V1}/conversations/${conversationId}/messages/${hello.messageId}/reaction`).send({ emoji: '❤️' }));
    const reply = await a.api.post(`${V1}/conversations/${conversationId}/messages`).send({ body: 'Hi', replyToId: hello.messageId, clientMessageId: cid() });
    upgrade(reply);
    assert.equal(reply.body.error.details.feature, 'replies');
    // Plain messages always work, and removing a reaction is always allowed.
    const mine = (await a.api.post(`${V1}/conversations/${conversationId}/messages`).send({ body: 'Hi back', clientMessageId: cid() }).expect(201)).body.data.message;
    await a.api.put(`${V1}/conversations/${conversationId}/messages/${hello.messageId}/reaction`).send({ emoji: null }).expect(200);

    // b has read a's message; without the feature a doesn't see that.
    await b.api.post(`${V1}/conversations/${conversationId}/read`).send({ upToMessageId: mine.messageId }).expect(200);
    const statusOf = async () => (await a.api.get(`${V1}/conversations/${conversationId}/messages`).expect(200)).body.data.items.find((m) => m.messageId === mine.messageId).status;
    assert.notEqual(await statusOf(), 'read');

    // A paid plan includes everything the Free plan used to.
    await a.api.post(`${V1}/purchases/verify`).send({ platform: 'dev', productId: 'zuneio.premium.monthly', purchaseToken: devPurchaseToken('zuneio.premium.monthly') }).expect(200);
    const paid = (await a.api.get(`${V1}/me/entitlements`).expect(200)).body.data;
    for (const k of CHAT) assert.equal(paid.features[k], true, k);
    assert.equal(await statusOf(), 'read');
    await a.api.put(`${V1}/conversations/${conversationId}/messages/${hello.messageId}/reaction`).send({ emoji: '❤️' }).expect(200);
    await a.api.post(`${V1}/conversations/${conversationId}/messages`).send({ body: 'Replying', replyToId: hello.messageId, clientMessageId: cid() }).expect(201);
    await a.api.post(`${V1}/conversations/${conversationId}/attachments`).send({ kind: 'photo', mimeType: 'image/jpeg', sizeBytes: 1000 }).expect(201);
    const call = (await a.api.post(`${V1}/calls`).send({ conversationId, media: 'video' }).expect(201)).body.data;
    await a.api.post(`${V1}/calls/${call.callId}/end`).send({}).expect(200);

    // The other member's plan decides only for them: b (free) can't start a call back.
    upgrade(await b.api.post(`${V1}/calls`).send({ conversationId, media: 'audio' }));
  });
});
