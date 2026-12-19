import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { invalidateSettings } from '../src/common/settings.js';
import { collectPersonalData, completeDeletion } from '../src/modules/account/account.service.js';
import { applyStoreEvent, createRazorpayOrder, membersWithFeature } from '../src/modules/billing/billing.service.js';
import { scoreCandidate } from '../src/modules/discovery/discovery.service.js';
import { devPurchaseToken } from '../src/providers/billing/devBilling.js';
import { clearLimits, http, match, member, prisma, redis, staff } from './setup/app.js';

const DAY = 86_400_000;
const from = (ms) => new Date(Date.now() + ms);
let gold;
let goldProduct;
let goldBefore;
let admin;

const setting = async (key, value) => {
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value }, update: { value } });
  invalidateSettings();
};
const KEYS = { 'gifts.enabled': 1, 'gifts.daily_max': 20, 'spotlight.enabled': 1, 'spotlight.hours': 24, 'spotlight.slots': 10, 'matches.super_enabled': 1, 'profiles.themes_enabled': 1, 'discovery.priority_enabled': 1 };

before(async () => {
  const plan = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'gold' } });
  goldBefore = plan.entitlements;
  goldProduct = await prisma.tbl_store_product.findFirst({ where: { platform: 'dev', plan_id: plan.plan_id } });
  gold = await prisma.tbl_subscription_plan.update({ where: { plan_key: 'gold' }, data: { entitlements: { ...plan.entitlements, profileThemes: true, priorityDiscovery: true } } });
  admin = await staff();
});
after(async () => {
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'gold' }, data: { entitlements: goldBefore } });
  await prisma.tbl_product_bonus.deleteMany();
});
beforeEach(async () => {
  await clearLimits();
  for (const pattern of ['msg:block:*', 'exposure:*']) {
    const keys = await redis.keys(pattern);
    if (keys.length) await redis.del(keys);
  }
  await prisma.tbl_profile_spotlight.deleteMany();
  await prisma.tbl_gift_sent.deleteMany();
  await prisma.tbl_gift_item.deleteMany();
  for (const [k, v] of Object.entries(KEYS)) await setting(k, v);
});

let subs = 0;
async function subscribe(m) {
  return prisma.tbl_user_subscription.create({
    data: { user_id: m.id, plan_id: gold.plan_id, product_id: goldProduct.product_id, platform: 'dev', status: 'active', original_transaction_id: `premium-${process.pid}-${++subs}`, started_at: new Date(), last_verified_at: new Date(), expires_at: from(30 * DAY) },
  });
}
async function goldMember(options) {
  const m = await member(options);
  await subscribe(m);
  return m;
}
const give = (m, type, quantity, expires = from(300 * DAY)) => prisma.tbl_user_credit.create({ data: { user_id: m.id, credit_type: type, quantity, remaining: quantity, source: 'purchase', expires_at: expires } });
const left = async (m, type) => (await prisma.tbl_user_credit.aggregate({ where: { user_id: m.id, credit_type: type, revoked_at: null }, _sum: { remaining: true } }))._sum.remaining ?? 0;
const gift = (data = {}) => prisma.tbl_gift_item.create({ data: { name: 'Rose', art: '🌹', tone: 'rose', cost: 2, ...data } });
const idem = () => crypto.randomUUID();
/** Somewhere nobody else is, for tests that look at everyone in Discover. */
async function moveTo(...members) {
  const geohash = [...crypto.randomBytes(5)].map((n) => '0123456789bcdefghjkmnpqrstuvwxyz'[n % 32]).join('');
  for (const m of members) await prisma.tbl_user_location_cell.update({ where: { user_id: m.id }, data: { geohash } });
}

// ─────────────────────────────────────────────── Themes

test('a theme needs the plan, shows to others while it lasts, and can always be taken off', async () => {
  const [a, b] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' })];
  const locked = await a.put('/me/profile-theme', { theme: 'ocean' }).expect(403);
  assert.equal(locked.body.error.code, 'BILLING_UPGRADE_REQUIRED');
  assert.equal(locked.body.error.details.feature, 'profileThemes');

  const sub = await subscribe(a);
  assert.deepEqual((({ theme, showing }) => ({ theme, showing }))((await a.put('/me/profile-theme', { theme: 'ocean' }).expect(200)).body.data), { theme: 'ocean', showing: true });
  await a.put('/me/profile-theme', { theme: 'neon' }).expect(400);
  assert.equal((await b.get(`/users/${a.id}/profile`).expect(200)).body.data.theme, 'ocean');
  assert.equal((await a.get('/me/preview').expect(200)).body.data.theme, 'ocean');
  await moveTo(a, b);
  assert.equal((await b.get('/discovery').expect(200)).body.data.items.find((i) => i.userId === String(a.id)).theme, 'ocean');
  await a.post('/discovery/action', { targetUserId: String(b.id), action: 'like' }).expect(200);
  await subscribe(b);
  assert.equal((await b.get('/discovery/likes-received').expect(200)).body.data.items[0].theme, 'ocean');

  await setting('profiles.themes_enabled', 0);
  assert.equal((await b.get(`/users/${a.id}/profile`).expect(200)).body.data.theme, null, 'switched off for everyone');
  await setting('profiles.themes_enabled', 1);
  await prisma.tbl_user_subscription.update({ where: { subscription_id: sub.subscription_id }, data: { expires_at: from(-DAY), status: 'expired' } });
  assert.equal((await b.get(`/users/${a.id}/profile`).expect(200)).body.data.theme, null, 'the plan ended');
  const kept = (await a.get('/me/profile-theme').expect(200)).body.data;
  assert.equal(kept.theme, 'ocean');
  assert.equal(kept.showing, false);
  assert.equal((await a.put('/me/profile-theme', { theme: null }).expect(200)).body.data.theme, null);
});

test('membersWithFeature: the highest live plan decides, and ended ones don’t count', async () => {
  const [a, b, c] = [await member(), await goldMember(), await goldMember()];
  await prisma.tbl_user_subscription.updateMany({ where: { user_id: c.id }, data: { expires_at: from(-DAY) } });
  assert.deepEqual([...(await membersWithFeature([a.id, b.id, c.id], 'profileThemes'))], [b.id]);
  assert.equal((await membersWithFeature([], 'profileThemes')).size, 0);
  const free = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'free' } });
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: { ...free.entitlements, profileThemes: true } } });
  assert.equal((await membersWithFeature([a.id, b.id, c.id], 'profileThemes')).size, 3);
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: free.entitlements } });
});

// ─────────────────────────────────────────────── Gifts

test('a gift arrives as a card, takes its credits once, and older apps still see text', async () => {
  const [a, b] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' })];
  const c = await match(a, b);
  const rose = await gift();
  await give(a, 'gift', 1, from(5 * DAY));
  await give(a, 'gift', 4);
  const shop = (await a.get('/gifts').expect(200)).body.data;
  assert.deepEqual(shop.items, [{ id: String(rose.gift_id), name: 'Rose', art: '🌹', tone: 'rose', cost: 2 }]);
  assert.equal(shop.credits, 5);
  assert.equal(shop.leftToday, 20);

  const clientMessageId = idem();
  const send = { giftId: String(rose.gift_id), note: '  For you,\n Ravi ', clientMessageId };
  const sent = (await a.post(`/conversations/${c.conversationId}/gifts`, send).expect(201)).body.data;
  assert.equal(sent.credits, 3);
  assert.deepEqual(sent.message.gift, { id: String(rose.gift_id), name: 'Rose', art: '🌹', tone: 'rose', note: 'For you, Ravi' });
  const again = (await a.post(`/conversations/${c.conversationId}/gifts`, send).expect(200)).body.data;
  assert.equal(again.duplicate, true);
  assert.equal(again.message.messageId, sent.message.messageId);
  assert.equal(await left(a, 'gift'), 3, 'a retry takes nothing');
  const grants = await prisma.tbl_user_credit.findMany({ where: { user_id: a.id, credit_type: 'gift' }, orderBy: { expires_at: 'asc' } });
  assert.deepEqual(grants.map((g) => g.remaining), [0, 3], 'the ones that end first are used first');

  const got = (await b.get(`/conversations/${c.conversationId}/messages`).expect(200)).body.data.items;
  assert.equal(got.length, 1);
  assert.deepEqual([got[0].kind, got[0].body, got[0].gift.note, got[0].gif], ['text', '🎁 Rose 🌹\nFor you, Ravi', 'For you, Ravi', null]);
  assert.equal((await b.get('/conversations').expect(200)).body.data.items[0].lastMessage.preview, '🎁 Rose 🌹 · For you, Ravi');
  const row = await prisma.tbl_message.findFirst({ where: { conversation_id: c.conversationId } });
  assert.ok(!row.body_enc.includes('Ravi') && !JSON.stringify(row.gif).includes('Ravi'), 'the note is stored encrypted');

  // Changing the shop doesn't change what was given.
  await admin.patch(`/gifts/${rose.gift_id}`, { name: 'Red rose', cost: 9 }).expect(200);
  assert.equal((await b.get(`/conversations/${c.conversationId}/messages`).expect(200)).body.data.items[0].gift.name, 'Rose');
});

test('a gift is never half sent: no credits, no message', async () => {
  const [a, b, stranger] = [await member(), await member(), await member()];
  const c = await match(a, b);
  const rose = await gift();
  const retired = await gift({ name: 'Old', is_activated: false, cost: 0 });
  const path = `/conversations/${c.conversationId}/gifts`;
  await give(a, 'gift', 1);
  assert.equal((await a.post(path, { giftId: String(rose.gift_id) }).expect(400)).body.error.code, 'BILLING_NO_CREDITS');
  assert.equal(await left(a, 'gift'), 1);
  assert.equal(await prisma.tbl_message.count({ where: { conversation_id: c.conversationId } }), 0);
  await a.post(path, { giftId: String(retired.gift_id) }).expect(404);
  await stranger.post(path, { giftId: String(rose.gift_id) }).expect(404);
  await a.post(path, { giftId: String(rose.gift_id), note: 'x'.repeat(141) }).expect(400);

  // Two at the same moment with credits for one.
  await give(a, 'gift', 1);
  const both = await Promise.all([a.post(path, { giftId: String(rose.gift_id) }), a.post(path, { giftId: String(rose.gift_id) })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 400]);
  assert.equal(await left(a, 'gift'), 0);

  await prisma.tbl_user_block.create({ data: { blocker_user_id: b.id, blocked_user_id: a.id } });
  await give(a, 'gift', 5);
  await a.post(path, { giftId: String(rose.gift_id) }).expect(404);
  assert.equal(await left(a, 'gift'), 5);
});

test('gift limits, the filter, forwarding, unsending and the switch', async () => {
  const [a, b, d] = [await member(), await member(), await member()];
  const [c, other] = [await match(a, b), await match(a, d)];
  const wave = await gift({ name: 'Wave', art: '👋', cost: 0 });
  const path = `/conversations/${c.conversationId}/gifts`;
  await b.put('/safety/message-filter', { offensive: false, money: false, contact: false, words: ['banana'] }).expect(200);
  const { message } = (await a.post(path, { giftId: String(wave.gift_id), note: 'banana split?' }).expect(201)).body.data;
  const seen = (await b.get(`/conversations/${c.conversationId}/messages`).expect(200)).body.data.items[0];
  assert.equal(seen.filtered, 'words');
  assert.equal((await b.get('/conversations').expect(200)).body.data.items[0].lastMessage.preview.includes('banana'), false);

  assert.equal((await a.post(`/conversations/${c.conversationId}/messages/${message.messageId}/forward`, { conversationIds: [String(other.conversationId)] }).expect(400)).body.error.code, 'MSG_FORWARD_NOT_ALLOWED');
  await a.del(`/conversations/${c.conversationId}/messages/${message.messageId}?for=everyone`).expect(200);
  const gone = (await b.get(`/conversations/${c.conversationId}/messages`).expect(200)).body.data.items[0];
  assert.deepEqual([gone.kind, gone.gift, gone.body], ['deleted', null, null]);
  assert.equal(await prisma.tbl_gift_sent.count({ where: { sender_user_id: a.id } }), 1, 'the record of it stays');

  await setting('gifts.daily_max', 2);
  await a.post(path, { giftId: String(wave.gift_id) }).expect(201);
  assert.equal((await a.post(path, { giftId: String(wave.gift_id) }).expect(429)).body.error.code, 'GIFT_DAILY_LIMIT');
  assert.equal((await a.get('/gifts').expect(200)).body.data.leftToday, 0);
  await setting('gifts.enabled', 0);
  await a.post(path, { giftId: String(wave.gift_id) }).expect(403);
  await a.get('/gifts').expect(403);
});

test('staff run the gift shop; members see it once something is on offer', async () => {
  const features = async () => (await http.get('/api/v1/config').expect(200)).body.data.features;
  assert.equal((await features()).gifts, false);
  assert.equal((await admin.post('/gifts/starter-set', {}).expect(201)).body.data.added, 9);
  assert.equal((await admin.post('/gifts/starter-set', {}).expect(409)).body.error.code, 'GIFTS_EXIST');
  const listed = (await admin.get('/gifts').expect(200)).body.data;
  assert.ok(listed.items.every((g) => !g.active), 'staff switch them on themselves');
  assert.equal((await features()).gifts, false);
  await admin.patch(`/gifts/${listed.items[0].id}`, { active: true }).expect(200);
  assert.equal((await features()).gifts, true);

  for (const bad of [{ art: 'rose' }, { art: '🌹🌹' }, { tone: 'pink' }, { cost: -1 }, { name: 'a\nb' }]) await admin.post('/gifts', { name: 'Kite', art: '🪁', tone: 'sky', cost: 1, ...bad }).expect(400);
  await admin.post('/gifts', { name: 'Family', art: '👨‍👩‍👧', tone: 'sky', cost: 1 }).expect(201);
  await (await staff('support_agent')).get('/gifts').expect(403);
  assert.ok(await prisma.tbl_audit_log.count({ where: { action: 'gift.updated' } }));
});

// ─────────────────────────────────────────────── Super Match

test('two Super Likes make a Super Match; one doesn’t', async () => {
  const [a, b, c] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' }), await member({ name: 'Dev' })];
  const act = async (x, y, action) => (await x.post('/discovery/action', { targetUserId: String(y.id), action }).expect(200)).body.data;
  assert.equal((await act(a, b, 'super_like')).superMatch, false);
  const done = await act(b, a, 'super_like');
  assert.deepEqual([done.matched, done.superMatch], [true, true]);
  await act(c, a, 'like');
  const plain = await act(a, c, 'like');
  assert.deepEqual([plain.matched, plain.superMatch], [true, false]);
  const list = (await a.get('/matches').expect(200)).body.data.items;
  assert.deepEqual(list.map((m) => [m.user.displayName, m.superMatch]).sort(), [['Dev', false], ['Ravi', true]]);
  assert.equal(await prisma.tbl_notification.count({ where: { user_id: a.id, title: 'It’s a Super Match!' } }), 1);
  await setting('matches.super_enabled', 0);
  assert.ok((await a.get('/matches').expect(200)).body.data.items.every((m) => !m.superMatch));
});

// ─────────────────────────────────────────────── Spotlight

test('Spotlight: uses one credit, shows only to people Discover would show them to, and counts views', async () => {
  const [star, viewer, picky, blocked] = [await member({ name: 'Star' }), await member({ name: 'Viewer' }), await member({ name: 'Picky' }), await member({ name: 'Blocked' })];
  await moveTo(star, viewer, picky, blocked);
  await prisma.tbl_user_preference.update({ where: { user_id: picky.id }, data: { gender_preferences: ['man'] } });
  await prisma.tbl_user_block.create({ data: { blocker_user_id: star.id, blocked_user_id: blocked.id } });

  assert.equal((await star.post('/discovery/spotlight').expect(400)).body.error.code, 'BILLING_NO_CREDITS');
  await give(star, 'spotlight', 2);
  const mine = (await star.post('/discovery/spotlight').expect(201)).body.data;
  assert.equal(mine.credits, 1);
  assert.equal(mine.active.seenBy, 0);
  assert.equal(Math.round((new Date(mine.active.endsAt) - new Date(mine.active.startedAt)) / 3_600_000), 24);
  assert.equal((await star.post('/discovery/spotlight').expect(409)).body.error.code, 'SPOTLIGHT_ACTIVE');
  assert.equal(await left(star, 'spotlight'), 1);

  const row = async (m) => (await m.get('/discovery/spotlight').expect(200)).body.data.items.map((i) => i.displayName);
  assert.deepEqual(await row(viewer), ['Star']);
  assert.deepEqual(await row(viewer), ['Star']);
  assert.deepEqual(await row(picky), []);
  assert.deepEqual(await row(blocked), []);
  assert.deepEqual(await row(star), [], 'never your own');
  assert.equal((await star.get('/discovery/spotlight/mine').expect(200)).body.data.active.seenBy, 1, 'one member, however often');

  await viewer.post('/discovery/action', { targetUserId: String(star.id), action: 'pass' }).expect(200);
  assert.deepEqual(await row(viewer), [], 'not somebody they passed on');
  await setting('spotlight.enabled', 0);
  assert.deepEqual(await row(picky), []);
  await star.post('/discovery/spotlight').expect(403);
});

test('Spotlight takes nothing when nobody would see it', async () => {
  const m = await member();
  await give(m, 'spotlight', 1);
  for (const [hide, show] of [
    [() => prisma.tbl_user_profile.update({ where: { user_id: m.id }, data: { discovery_paused: true } }), () => prisma.tbl_user_profile.update({ where: { user_id: m.id }, data: { discovery_paused: false } })],
    [() => prisma.tbl_user_visibility_setting.upsert({ where: { user_id: m.id }, create: { user_id: m.id, incognito_until: from(DAY) }, update: { incognito_until: from(DAY) } }), () => prisma.tbl_user_visibility_setting.update({ where: { user_id: m.id }, data: { incognito_until: null } })],
  ]) {
    await hide();
    assert.equal((await m.post('/discovery/spotlight').expect(409)).body.error.code, 'SPOTLIGHT_HIDDEN');
    await show();
  }
  assert.equal(await left(m, 'spotlight'), 1);
  await m.post('/discovery/spotlight').expect(201);
});

// ─────────────────────────────────────────────── Priority

test('priority helps a little, less than a Boost, and doesn’t add to one', async () => {
  const c = { user_id: 1n, interests: [], profile: {}, prompt_answers: [], _count: { media: 0 }, last_active_at: null, preference: {} };
  const ctx = { now: new Date(), personalized: true, interestIds: new Set(), superLikers: new Set(), priorityPoints: 2 };
  const score = (extra) => Math.floor(scoreCandidate(c, { ...ctx, ...extra }).score);
  assert.equal(score({}), 0);
  assert.equal(score({ prioritised: new Set([1n]) }), 2);
  assert.equal(score({ prioritised: new Set([1n]), boosted: new Set([1n]) }), 5);
  assert.equal(score({ prioritised: new Set([1n]), personalized: false }), -28);

  const [viewer, plain, gilded] = [await member({ name: 'Viewer' }), await member({ name: 'Plain' }), await goldMember({ name: 'Gilded' })];
  await moveTo(viewer, plain, gilded);
  const names = async () => (await viewer.get('/discovery').expect(200)).body.data.items.map((i) => i.displayName);
  assert.deepEqual(await names(), ['Gilded', 'Plain']);
});

// ─────────────────────────────────────────────── Bundles

const bundle = (productId, bonus) => admin.patch(`/billing/products/${productId}`, { bonus });

test('a bundle’s extras come with the purchase and each renewal, and go with a refund', async () => {
  await bundle(goldProduct.product_id, [{ creditType: 'super_like', quantity: 5, validMonths: 2 }, { creditType: 'gift', quantity: 10 }]).expect(200);
  await bundle(goldProduct.product_id, [{ creditType: 'gift', quantity: 1 }, { creditType: 'gift', quantity: 2 }]).expect(400);
  const catalogue = (await http.get('/api/v1/plans?platform=dev').set('Authorization', `Bearer ${(await member()).token}`).expect(200)).body.data;
  const offered = catalogue.plans.flatMap((p) => p.products).find((p) => p.productId === goldProduct.store_product_id);
  assert.deepEqual(offered.bonus.map((b) => [b.creditType, b.quantity]), [['super_like', 5], ['gift', 10]]);
  assert.ok(offered.bonus.every((b) => b.validMonths >= 1), 'says how long they last');

  const m = await member();
  const token = devPurchaseToken(goldProduct.store_product_id);
  const nonce = token.split(':')[2];
  const buy = () => m.post('/purchases/verify', { platform: 'dev', productId: goldProduct.store_product_id, purchaseToken: token }).expect(200);
  assert.deepEqual((({ superLike, gift: g }) => [superLike, g])((await buy()).body.data.credits), [5, 10]);
  await buy();
  assert.equal(await left(m, 'gift'), 10, 'the same purchase counts once');
  const renewal = { originalTransactionId: `dev-orig-${nonce}`, storeTransactionId: `dev-renew-${nonce}`, event: 'renewed', expiresAt: from(60 * DAY) };
  await applyStoreEvent('dev', renewal);
  await applyStoreEvent('dev', renewal);
  assert.equal(await left(m, 'gift'), 20);
  await applyStoreEvent('dev', { ...renewal, event: 'refunded' });
  assert.equal(await left(m, 'gift'), 10, 'only what that payment bought');
  await bundle(goldProduct.product_id, []).expect(200);
});

test('gift and Spotlight packs: sold apart from the packs older apps know, and named everywhere', async () => {
  const id = `zuneio.test.gift.${process.pid}`;
  const made = (await admin.post('/billing/products', { kind: 'consumable', platform: 'dev', storeProductId: id, creditType: 'gift', creditQuantity: 50, bonus: [{ creditType: 'spotlight', quantity: 1 }] }).expect(201)).body.data;
  assert.deepEqual(made.bonus, [{ creditType: 'spotlight', quantity: 1, validMonths: 12 }]);
  const m = await member();
  const shop = (await m.get('/plans?platform=dev').expect(200)).body.data;
  assert.ok(shop.packs.every((p) => ['boost', 'super_like'].includes(p.creditType)));
  assert.deepEqual(shop.extraPacks.filter((p) => p.productId === id), [{ productId: id, platform: 'dev', creditType: 'gift', quantity: 50, validMonths: 12, bonus: [{ creditType: 'spotlight', quantity: 1, validMonths: 12 }] }]);
  const bought = (await m.post('/purchases/verify', { platform: 'dev', productId: id, purchaseToken: devPurchaseToken(id) }).expect(200)).body.data;
  assert.deepEqual([bought.credits.gift, bought.credits.spotlight, bought.credits.boost], [50, 1, 0]);
  assert.equal((await m.get('/me/purchases').expect(200)).body.data[0].product, '50 gift credits');
  const finance = (await admin.get(`/finance/members/${m.id}`).expect(200)).body.data;
  assert.equal(finance.transactions[0].product, '50 gift credits');
  assert.equal(finance.credits.gift, 50);
  await admin.post(`/users/${m.id}/credits`, { type: 'spotlight', quantity: 2, reason: 'a thank you' }).expect(201);
  assert.equal(await left(m, 'spotlight'), 3);
  await prisma.tbl_store_product.update({ where: { product_id: BigInt(made.productId) }, data: { is_activated: false } });
  await assert.rejects(createRazorpayOrder({ user_id: m.id }, id));
});

// ─────────────────────────────────────────────── Their data

test('export lists it, and deleting an account forgets it', async () => {
  const [a, b] = [await goldMember({ name: 'Asha' }), await member()];
  const c = await match(a, b);
  const wave = await gift({ cost: 0 });
  await a.put('/me/profile-theme', { theme: 'rose' }).expect(200);
  await give(a, 'spotlight', 1);
  await a.post('/discovery/spotlight').expect(201);
  await a.post(`/conversations/${c.conversationId}/gifts`, { giftId: String(wave.gift_id) }).expect(201);
  const data = await collectPersonalData(a.id);
  assert.equal(data.profileTheme, 'rose');
  assert.equal(data.spotlights.length, 1);
  assert.deepEqual(data.giftsSent.map((g) => [g.gift, g.credits]), [['Rose', 0]]);

  const request = await prisma.tbl_user_deletion_request.create({ data: { user_id: a.id, previous_status: 'active', due_at: from(-60_000) } });
  await completeDeletion(request.request_id);
  assert.equal(await prisma.tbl_profile_theme.count({ where: { user_id: a.id } }), 0);
  assert.equal(await prisma.tbl_profile_spotlight.count({ where: { user_id: a.id } }), 0);
  assert.deepEqual(await prisma.tbl_gift_sent.findMany({ select: { sender_user_id: true, cost: true } }), [{ sender_user_id: null, cost: 0 }]);
});

test('staff see the five rows with totals', async () => {
  const { items } = (await admin.get('/extras/overview').expect(200)).body.data;
  const by = Object.fromEntries(items.map((i) => [i.key, i]));
  for (const key of ['profileThemes', 'gifts', 'spotlight', 'superMatch', 'priorityDiscovery']) assert.equal(by[key]?.ready, true, key);
  assert.ok(by.superMatch.usage[0].value >= 1);
  assert.ok(by.priorityDiscovery.plans.includes(gold.name));
});
