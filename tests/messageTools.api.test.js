import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openText } from '../src/common/crypto.js';
import { invalidateSettings } from '../src/common/settings.js';
import { collectPersonalData, completeDeletion } from '../src/modules/account/account.service.js';
import { boostScheduleSweep } from '../src/modules/billing/boostSchedule.service.js';
import { filterReason } from '../src/modules/chat/messageFilter.js';
import { clientIdFor, scheduledMessagesSweep } from '../src/modules/chat/scheduledMessages.service.js';
import { clearLimits, http, match, member, prisma, redis, staff } from './setup/app.js';

const MINUTE = 60_000;
const DAY = 86_400_000;
const from = (ms) => new Date(Date.now() + ms);
let gold;
let product;
let goldBefore;

before(async () => {
  const plan = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'gold' } });
  goldBefore = plan.entitlements;
  product = await prisma.tbl_store_product.findFirst({ where: { platform: 'dev', plan_id: plan.plan_id } });
  gold = await prisma.tbl_subscription_plan.update({ where: { plan_key: 'gold' }, data: { entitlements: { ...plan.entitlements, scheduledMessages: true, matchCollections: true, boostSchedule: true } } });
});
const setting = async (key, value) => {
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value }, update: { value } });
  invalidateSettings();
};
beforeEach(async () => {
  await clearLimits();
  const blocks = await redis.keys('msg:block:*');
  if (blocks.length) await redis.del(blocks);
  await prisma.tbl_scheduled_message.deleteMany();
  await prisma.tbl_boost_schedule.deleteMany();
  for (const k of ['messages.scheduled_enabled', 'messages.filter_enabled', 'matches.collections_enabled', 'billing.boost_schedule_enabled']) await setting(k, 1);
  await setting('messages.scheduled_max', 10);
});

let subs = 0;
async function subscribe(m) {
  return prisma.tbl_user_subscription.create({
    data: { user_id: m.id, plan_id: gold.plan_id, product_id: product.product_id, platform: 'dev', status: 'active', original_transaction_id: `tools-${process.pid}-${++subs}`, started_at: new Date(), last_verified_at: new Date(), expires_at: from(30 * DAY) },
  });
}
async function goldMember(options) {
  const m = await member(options);
  await subscribe(m);
  return m;
}
const boosts = (m, quantity) => prisma.tbl_user_credit.create({ data: { user_id: m.id, credit_type: 'boost', quantity, remaining: quantity, source: 'purchase', expires_at: from(300 * DAY) } });
const left = async (m) => (await prisma.tbl_user_credit.aggregate({ where: { user_id: m.id, credit_type: 'boost' }, _sum: { remaining: true } }))._sum.remaining ?? 0;
const notices = (m, title) => prisma.tbl_notification.findMany({ where: { user_id: m.id, ...(title ? { title } : {}) } });

// ─────────────────────────────────────────────── Send later

test('a message is sent once, at its time, as a normal message', async () => {
  const [a, b] = [await goldMember({ name: 'Asha' }), await member({ name: 'Ravi' })];
  const c = await match(a, b);
  const path = `/conversations/${c.conversationId}`;
  const { body } = await a.post(`${path}/scheduled`, { body: '  Good luck today! ', sendAt: from(10 * MINUTE).toISOString() }).expect(201);
  assert.equal(body.data.body, 'Good luck today!');
  assert.equal(body.data.status, 'waiting');
  const row = await prisma.tbl_scheduled_message.findFirst({ where: { sender_user_id: a.id } });
  assert.ok(!row.body_enc.includes('Good luck'), 'stored encrypted');

  assert.equal((await scheduledMessagesSweep()).sent, 0, 'not before its time');
  assert.equal((await b.get(`${path}/messages`).expect(200)).body.data.items.length, 0);
  assert.equal((await b.get(`${path}/scheduled`).expect(200)).body.data.items.length, 0, 'the other member never sees it waiting');

  assert.equal((await scheduledMessagesSweep(from(11 * MINUTE))).sent, 1);
  assert.equal((await scheduledMessagesSweep(from(12 * MINUTE))).sent, 0);
  const got = (await b.get(`${path}/messages`).expect(200)).body.data.items;
  assert.deepEqual(got.map((m) => [m.body, m.kind, m.mine]), [['Good luck today!', 'text', false]]);
  assert.equal((await notices(b, 'New message')).length, 1);
  assert.equal((await a.get(`${path}/scheduled`).expect(200)).body.data.items.length, 0);
  assert.equal((await prisma.tbl_scheduled_message.findUnique({ where: { scheduled_id: row.scheduled_id } })).body_enc, '', 'the text is only kept once');
});

test('a sweep that stopped after sending does not send it again', async () => {
  const [a, b] = [await goldMember(), await member()];
  const c = await match(a, b);
  const { body } = await a.post(`/conversations/${c.conversationId}/scheduled`, { body: 'Only once please', sendAt: from(6 * MINUTE).toISOString() }).expect(201);
  const id = BigInt(body.data.scheduledId);
  await scheduledMessagesSweep(from(7 * MINUTE));
  // As if the process had died between sending and recording it.
  await prisma.tbl_scheduled_message.update({ where: { scheduled_id: id }, data: { status: 'sending', claimed_at: from(-10 * MINUTE), body_enc: (await prisma.tbl_message.findFirst({ where: { client_message_id: clientIdFor(id) } })).body_enc } });
  await scheduledMessagesSweep(from(8 * MINUTE));
  assert.equal(await prisma.tbl_message.count({ where: { conversation_id: c.conversationId } }), 1);
  assert.equal((await prisma.tbl_scheduled_message.findUnique({ where: { scheduled_id: id } })).status, 'sent');
});

test('two sweeps at the same moment send one message', async () => {
  const [a, b] = [await goldMember(), await member()];
  const c = await match(a, b);
  await a.post(`/conversations/${c.conversationId}/scheduled`, { body: 'Hello there', sendAt: from(6 * MINUTE).toISOString() }).expect(201);
  const at = from(7 * MINUTE);
  const runs = await Promise.all([scheduledMessagesSweep(at), scheduledMessagesSweep(at)]);
  assert.equal(runs[0].sent + runs[1].sent, 1);
  assert.equal(await prisma.tbl_message.count({ where: { conversation_id: c.conversationId } }), 1);
});

test('cancelling gives the text back; other members cannot', async () => {
  const [a, b] = [await goldMember(), await goldMember()];
  const c = await match(a, b);
  const path = `/conversations/${c.conversationId}/scheduled`;
  const { body } = await a.post(path, { body: 'Rewrite me', sendAt: from(DAY).toISOString() }).expect(201);
  await b.del(`${path}/${body.data.scheduledId}`).expect(404);
  assert.equal((await a.del(`${path}/${body.data.scheduledId}`).expect(200)).body.data.body, 'Rewrite me');
  await a.del(`${path}/${body.data.scheduledId}`).expect(404);
  assert.equal((await scheduledMessagesSweep(from(2 * DAY))).sent, 0);
});

test('times, length, empty text and the number waiting are checked', async () => {
  const [a, b] = [await goldMember(), await member()];
  const c = await match(a, b);
  const path = `/conversations/${c.conversationId}/scheduled`;
  const code = async (body, status) => (await a.post(path, body).expect(status)).body.error.code;
  assert.equal(await code({ body: 'Hi', sendAt: from(MINUTE).toISOString() }, 400), 'SCHEDULE_TOO_SOON');
  assert.equal(await code({ body: 'Hi', sendAt: from(31 * DAY).toISOString() }, 400), 'SCHEDULE_TOO_FAR');
  assert.equal(await code({ body: '  ', sendAt: from(DAY).toISOString() }, 400), 'MSG_EMPTY');
  assert.equal(await code({ body: 'x'.repeat(5000), sendAt: from(DAY).toISOString() }, 400), 'MSG_TOO_LONG');
  assert.equal(await code({ body: 'Hi', sendAt: 'soon' }, 400), 'VALIDATION_FAILED');
  await setting('messages.scheduled_max', 2);
  const tries = await Promise.all([1, 2, 3, 4].map((i) => a.post(path, { body: `Message ${i}`, sendAt: from(DAY).toISOString() })));
  assert.deepEqual(tries.map((r) => r.status).sort(), [201, 201, 409, 409]);
});

test('sending later needs a plan that includes it, and can be switched off', async () => {
  const [a, b] = [await member(), await goldMember()];
  const c = await match(a, b);
  const path = `/conversations/${c.conversationId}/scheduled`;
  const r = await a.post(path, { body: 'Hi', sendAt: from(DAY).toISOString() }).expect(403);
  assert.equal(r.body.error.code, 'BILLING_UPGRADE_REQUIRED');
  assert.equal(r.body.error.details.feature, 'scheduledMessages');
  await b.post(path, { body: 'Hi', sendAt: from(10 * MINUTE).toISOString() }).expect(201);
  await setting('messages.scheduled_enabled', 0);
  assert.equal((await b.post(path, { body: 'Hi', sendAt: from(DAY).toISOString() }).expect(403)).body.error.code, 'SCHEDULE_OFF');
  assert.equal((await scheduledMessagesSweep(from(11 * MINUTE))).sent, 0);
  assert.equal((await http.get('/api/v1/config').expect(200)).body.data.features.scheduledMessages, false);
});

test('unmatched or blocked: nothing is sent and nothing is said', async () => {
  const a = await goldMember();
  for (const how of ['unmatch', 'block']) {
    const b = await member();
    const c = await match(a, b);
    await a.post(`/conversations/${c.conversationId}/scheduled`, { body: `Hello after ${how}`, sendAt: from(10 * MINUTE).toISOString() }).expect(201);
    if (how === 'unmatch') await b.post(`/matches/${c.matchId}/unmatch`).expect(200);
    else await b.post(`/users/${a.id}/block`).expect(200);
    assert.equal((await scheduledMessagesSweep(from(11 * MINUTE))).dropped, 1);
    assert.equal(await prisma.tbl_message.count({ where: { conversation_id: c.conversationId } }), 0);
  }
  assert.equal((await notices(a)).length, 0);
});

test('too late or a suspended sender: not sent, and the sender is told without any detail', async () => {
  const [a, b] = [await goldMember(), await member({ name: 'Ravi' })];
  const c = await match(a, b);
  const path = `/conversations/${c.conversationId}/scheduled`;
  await a.post(path, { body: 'Good morning', sendAt: from(10 * MINUTE).toISOString() }).expect(201);
  assert.equal((await scheduledMessagesSweep(from(10 * MINUTE + 3 * 60 * MINUTE))).failed, 1);
  const [item] = (await a.get(path).expect(200)).body.data.items;
  assert.deepEqual([item.status, item.failReason, item.body], ['failed', 'late', 'Good morning']);
  const [n] = await notices(a, 'A message wasn’t sent');
  assert.ok(!/Ravi|Good morning/.test(n.title + n.body));
  assert.equal((await a.del(`${path}/${item.scheduledId}`).expect(200)).body.data.body, 'Good morning');

  await a.post(path, { body: 'Another one', sendAt: from(10 * MINUTE).toISOString() }).expect(201);
  await prisma.tbl_user_master.update({ where: { user_id: a.id }, data: { suspended_until: from(DAY) } });
  assert.equal((await scheduledMessagesSweep(from(11 * MINUTE))).failed, 1);
  assert.equal(await prisma.tbl_message.count({ where: { conversation_id: c.conversationId } }), 0);
});

test('the same text scheduled to many people is refused like any mass message', async () => {
  const a = await goldMember();
  const limit = 5; // messages.duplicate_conversation_limit
  await setting('messages.duplicate_conversation_limit', limit);
  const chats = [];
  for (let i = 0; i < limit + 2; i++) {
    const c = await match(a, await member());
    chats.push(c);
    await a.post(`/conversations/${c.conversationId}/scheduled`, { body: 'Hey beautiful, I would love to get to know you', sendAt: from(10 * MINUTE).toISOString() }).expect(201);
  }
  const total = { sent: 0, failed: 0 };
  for (let i = 0; i < 4; i++) {
    const r = await scheduledMessagesSweep(from(11 * MINUTE));
    total.sent += r.sent;
    total.failed += r.failed;
  }
  assert.deepEqual(total, { sent: limit, failed: 2 });
});

// ─────────────────────────────────────────────── Message filter

test('what each rule catches, and what it leaves alone', () => {
  const on = (o) => ({ offensive: false, money: false, contact: false, words: [], pattern: null, ...o });
  const rude = on({ offensive: true });
  for (const t of ['you bitch', 'FUCKING answer me', 'b1tch', 'fuuuuck', 'Send nudes', 'tu chutiya hai', 'तू चूतिया है', 'ભોસડી ના']) assert.equal(filterReason(rude, t), 'offensive', t);
  for (const t of ['My class starts at 9', 'I live in Scunthorpe', 'That was a great cocktail', 'Going to the grape farm', 'नमस्ते, कैसे हो?', 'I passed my assessment']) assert.equal(filterReason(rude, t), null, t);
  assert.equal(filterReason(on({ money: true }), 'Can you send me some money on gpay'), 'money');
  assert.equal(filterReason(on({ money: true }), 'Tell me the OTP you got'), 'money');
  assert.equal(filterReason(on({ contact: true }), 'Text me on whatsapp +91 98765 43210'), 'contact');
  assert.equal(filterReason(on({ contact: true }), 'Look at www.example.com'), 'contact');
  assert.equal(filterReason(on({ contact: true }), 'you bitch'), null);
  assert.equal(filterReason(null, 'you bitch'), null);
});

test('a filtered message is covered, not quoted in the inbox and not announced', async () => {
  const [a, b] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' })];
  const c = await match(a, b);
  const saved = (await a.put('/safety/message-filter', { offensive: true, money: false, contact: false, words: [' Hookup ', 'hookup', 'my place', 'घर आओ'] }).expect(200)).body.data;
  assert.deepEqual(saved.words, ['hookup', 'my place', 'घर आओ']);
  const row = await prisma.tbl_message_filter.findUnique({ where: { user_id: a.id } });
  assert.ok(!row.rules_enc.includes('hookup'), 'their words are stored encrypted');

  const send = async (text, extra) => (await b.post(`/conversations/${c.conversationId}/messages`, { body: text, ...extra }).expect(201)).body.data.message;
  const first = await send('Want a HOOKUP tonight?');
  assert.equal(first.filtered, undefined, 'the sender is not told');
  assert.equal((await notices(a, 'New message')).length, 0);
  let inbox = (await a.get('/conversations').expect(200)).body.data;
  assert.equal(inbox.items[0].lastMessage.preview, 'Message hidden by your filter');
  assert.equal(inbox.items[0].unreadCount, 1, 'it is still there, waiting');

  await send('Come to  my   place');
  await send('तुम मेरे घर आओ ना');
  await send('Replying to myself', { replyToId: first.messageId });
  await send('Nice weather today');
  const items = (await a.get(`/conversations/${c.conversationId}/messages`).expect(200)).body.data.items.reverse();
  assert.deepEqual(items.map((m) => m.filtered ?? null), ['words', 'words', 'words', null, null]);
  assert.equal(items[0].body, 'Want a HOOKUP tonight?', 'kept, so "Show" needs no second request');
  assert.equal(items[3].replyTo.preview, 'Message hidden by your filter');
  assert.equal((await notices(a, 'New message')).length, 1, 'ordinary messages still arrive as usual');

  const theirs = (await b.get(`/conversations/${c.conversationId}/messages`).expect(200)).body.data.items;
  assert.ok(theirs.every((m) => m.filtered === undefined));

  // Their own words are never hidden from them.
  await a.post(`/conversations/${c.conversationId}/messages`, { body: 'No hookup, thanks' }).expect(201);
  inbox = (await a.get('/conversations').expect(200)).body.data;
  assert.equal(inbox.items[0].lastMessage.preview, 'No hookup, thanks');

  await a.put('/safety/message-filter', { offensive: false, money: false, contact: false, words: [] }).expect(200);
  assert.equal(await prisma.tbl_message_filter.count({ where: { user_id: a.id } }), 0);
  assert.ok((await a.get(`/conversations/${c.conversationId}/messages`).expect(200)).body.data.items.every((m) => !m.filtered), 'switching it off brings everything back');
});

test('notes on likes are filtered too', async () => {
  const [a, b] = [await goldMember(), await member({ gender: 'man' })];
  const free = await member();
  for (const m of [a, free]) {
    await m.put('/safety/message-filter', { offensive: true, money: false, contact: false, words: [] }).expect(200);
    await b.post('/discovery/action', { targetUserId: m.id.toString(), action: 'like', note: 'Sexy bitch you are' }).expect(200);
  }
  const [like] = (await a.get('/discovery/likes-received').expect(200)).body.data.items;
  assert.deepEqual([like.note, like.noteFiltered], ['Sexy bitch you are', true]);
  const teaser = JSON.stringify((await free.get('/discovery/likes-received').expect(200)).body.data);
  assert.ok(!teaser.includes('Sexy'), 'not even the first word');
});

test('the filter checks what it is given, and can be switched off for everyone', async () => {
  const a = await member();
  const rules = { offensive: false, money: false, contact: false };
  await a.put('/safety/message-filter', { ...rules, words: ['a'] }).expect(400);
  await a.put('/safety/message-filter', { ...rules, words: Array.from({ length: 51 }, (_, i) => `word${i}`) }).expect(400);
  await a.put('/safety/message-filter', { offensive: true }).expect(400);
  await a.put('/safety/message-filter', { ...rules, words: ['(((', '.+.+'] }).expect(200);
  const b = await member();
  const c = await match(a, b);
  await c.say(b, 'Anything at all');
  assert.equal((await a.get(`/conversations/${c.conversationId}/messages`).expect(200)).body.data.items[0].filtered, null, 'words are not patterns');
  await setting('messages.filter_enabled', 0);
  assert.equal((await a.put('/safety/message-filter', { ...rules, words: [] }).expect(403)).body.error.code, 'FILTER_OFF');
});

// ─────────────────────────────────────────────── Collections

test('collections hold matches, and only their owner sees them', async () => {
  const [a, b, d] = [await goldMember(), await goldMember(), await member()];
  const [ab, ad] = [await match(a, b), await match(a, d)];
  const made = (await a.post('/me/collections', { name: '  Coffee   soon ' }).expect(201)).body.data;
  assert.deepEqual([made.name, made.count], ['Coffee soon', 0]);
  assert.ok(!(await prisma.tbl_match_collection.findFirst({ where: { user_id: a.id } })).name_enc.includes('Coffee'));
  const path = `/me/collections/${made.collectionId}`;
  assert.equal((await a.put(`${path}/matches/${ab.matchId}`, { included: true }).expect(200)).body.data.count, 1);
  assert.equal((await a.put(`${path}/matches/${ab.matchId}`, { included: true }).expect(200)).body.data.count, 1, 'twice is once');

  const all = (await a.get('/matches').expect(200)).body.data.items;
  assert.deepEqual(new Map(all.map((m) => [m.matchId, m.collectionIds])), new Map([[ad.matchId.toString(), []], [ab.matchId.toString(), [made.collectionId]]]));
  assert.deepEqual((await a.get(`/matches?collectionId=${made.collectionId}`).expect(200)).body.data.items.map((m) => m.matchId), [ab.matchId.toString()]);

  assert.deepEqual((await b.get('/matches').expect(200)).body.data.items[0].collectionIds, []);
  await b.get(`/matches?collectionId=${made.collectionId}`).expect(404);
  await b.put(path, { name: 'Mine now' }).expect(404);
  await b.put(`${path}/matches/${ab.matchId}`, { included: true }).expect(404);
  await b.del(path).expect(404);
  const stranger = await match(b, d);
  await a.put(`${path}/matches/${stranger.matchId}`, { included: true }).expect(404);

  await b.post(`/matches/${ab.matchId}/unmatch`).expect(200);
  assert.equal((await a.get('/me/collections').expect(200)).body.data.items[0].count, 0, 'a match that ended is not counted');
});

test('names, limits and plans for collections', async () => {
  const a = await goldMember();
  await setting('matches.collections_max', 2);
  await a.post('/me/collections', { name: 'One' }).expect(201);
  assert.equal((await a.post('/me/collections', { name: 'one' }).expect(409)).body.error.code, 'COLLECTION_EXISTS');
  await a.post('/me/collections', { name: ' ' }).expect(400);
  await a.post('/me/collections', { name: 'x'.repeat(31) }).expect(400);
  const two = (await a.post('/me/collections', { name: 'Two' }).expect(201)).body.data;
  assert.equal((await a.post('/me/collections', { name: 'Three' }).expect(409)).body.error.code, 'COLLECTIONS_FULL');
  assert.equal((await a.put(`/me/collections/${two.collectionId}`, { name: 'Second' }).expect(200)).body.data.name, 'Second');

  const b = await member();
  const m = await match(a, b);
  await a.put(`/me/collections/${two.collectionId}/matches/${m.matchId}`, { included: true }).expect(200);
  await prisma.tbl_user_subscription.updateMany({ where: { user_id: a.id }, data: { status: 'expired', expires_at: from(-DAY) } });
  // The plan is over: what they have stays theirs to look at and clear.
  assert.equal((await a.get('/me/collections').expect(200)).body.data.items.length, 2);
  assert.equal((await a.post('/me/collections', { name: 'Four' }).expect(403)).body.error.details.feature, 'matchCollections');
  await a.put(`/me/collections/${two.collectionId}/matches/${m.matchId}`, { included: true }).expect(403);
  await a.put(`/me/collections/${two.collectionId}/matches/${m.matchId}`, { included: false }).expect(200);
  await a.del(`/me/collections/${two.collectionId}`).expect(200);
  assert.equal(await prisma.tbl_match_master.count({ where: { match_id: m.matchId, status: 'active' } }), 1, 'the match itself is untouched');
  await setting('matches.collections_max', 10);
});

// ─────────────────────────────────────────────── Scheduled Boosts

test('a Boost starts at its time and only then uses a credit', async () => {
  const a = await goldMember();
  await boosts(a, 1);
  const at = from(10 * MINUTE);
  await a.post('/me/boosts/schedule', { startAt: at.toISOString() }).expect(201);
  assert.equal(await left(a), 1);
  assert.equal((await a.post('/me/boosts/schedule', { startAt: from(3 * 60 * MINUTE).toISOString() }).expect(400)).body.error.code, 'BILLING_NO_CREDITS');
  assert.equal((await boostScheduleSweep()).started, 0);
  const due = from(11 * MINUTE);
  const runs = await Promise.all([boostScheduleSweep(due), boostScheduleSweep(due)]);
  assert.equal(runs[0].started + runs[1].started, 1);
  assert.equal(await left(a), 0);
  const row = await prisma.tbl_boost_schedule.findFirst({ where: { user_id: a.id }, include: { boost: true } });
  assert.equal(row.status, 'started');
  assert.equal(row.boost.user_id, a.id);
  assert.equal((await notices(a, 'Your Boost has started')).length, 1);
  assert.equal((await a.get('/me/boosts/schedule').expect(200)).body.data.items.length, 0);
});

test('a Boost that cannot start costs nothing and says why', async () => {
  const cases = [
    ['hidden', (a) => prisma.tbl_user_master.update({ where: { user_id: a.id }, data: { discovery_eligible: false } }), 11 * MINUTE, 1],
    ['no_credits', (a) => prisma.tbl_user_credit.updateMany({ where: { user_id: a.id }, data: { remaining: 0 } }), 11 * MINUTE, 0],
    ['late', () => null, 10 * MINUTE + 61 * MINUTE, 1],
  ];
  for (const [reason, change, after, remaining] of cases) {
    const a = await goldMember();
    await boosts(a, 1);
    await a.post('/me/boosts/schedule', { startAt: from(10 * MINUTE).toISOString() }).expect(201);
    await change(a);
    assert.equal((await boostScheduleSweep(from(after))).skipped, 1, reason);
    assert.equal(await left(a), remaining, reason);
    assert.equal(await prisma.tbl_user_boost.count({ where: { user_id: a.id } }), 0);
    const [item] = (await a.get('/me/boosts/schedule').expect(200)).body.data.items;
    assert.deepEqual([item.status, item.reason], ['skipped', reason]);
    assert.equal((await notices(a, 'Your scheduled Boost didn’t start')).length, 1);
    await a.del(`/me/boosts/schedule/${item.scheduleId}`).expect(200);
  }
});

test('one already running: it waits its turn, then gives up without using a credit', async () => {
  const a = await goldMember();
  await boosts(a, 2);
  await a.post('/me/boosts/schedule', { startAt: from(10 * MINUTE).toISOString() }).expect(201);
  await a.post('/me/boosts').expect(201);
  assert.equal((await boostScheduleSweep(from(11 * MINUTE))).retry, 1);
  assert.equal(await left(a), 1);
  await prisma.tbl_user_boost.updateMany({ where: { user_id: a.id }, data: { ends_at: from(5 * 60 * MINUTE) } });
  assert.equal((await boostScheduleSweep(from(72 * MINUTE))).skipped, 1);
  assert.equal((await prisma.tbl_boost_schedule.findFirst({ where: { user_id: a.id } })).skip_reason, 'busy');
  assert.equal(await left(a), 1);
});

test('times, overlaps, plans and other members', async () => {
  const [a, b] = [await goldMember(), await member()];
  await boosts(a, 5);
  await boosts(b, 1);
  const code = async (m, startAt, status) => (await m.post('/me/boosts/schedule', { startAt: startAt.toISOString() }).expect(status)).body.error.code;
  assert.equal(await code(a, from(MINUTE), 400), 'SCHEDULE_TOO_SOON');
  assert.equal(await code(a, from(15 * DAY), 400), 'SCHEDULE_TOO_FAR');
  const { body } = await a.post('/me/boosts/schedule', { startAt: from(60 * MINUTE).toISOString() }).expect(201);
  assert.equal(await code(a, from(75 * MINUTE), 409), 'SCHEDULE_OVERLAPS');
  assert.equal(await code(b, from(60 * MINUTE), 403), 'BILLING_UPGRADE_REQUIRED');
  await b.del(`/me/boosts/schedule/${body.data.scheduleId}`).expect(404);
  await setting('billing.boost_schedule_enabled', 0);
  assert.equal(await code(a, from(3 * 60 * MINUTE), 403), 'BOOST_SCHEDULE_OFF');
});

test('suggested times say whether they come from people nearby', async () => {
  // An area of its own, so likes from other tests and earlier runs don't count.
  const letters = '0123456789bcdefghjkmnpqrstuvwxyz';
  const cell = `${Array.from({ length: 3 }, () => letters[crypto.randomInt(32)]).join('')}ud2`;
  const move = (m) => prisma.tbl_user_location_cell.update({ where: { user_id: m.id }, data: { geohash: cell } });
  const a = await goldMember();
  await move(a);
  const quiet = (await a.get('/me/boosts/schedule?utcOffsetMinutes=330').expect(200)).body.data.suggestions;
  assert.equal(quiet.basis, 'general');
  const hourIn = (iso) => new Date(new Date(iso).getTime() + 330 * MINUTE).getUTCHours();
  assert.ok(quiet.times.length === 3 && quiet.times.every((t) => [20, 21].includes(hourIn(t)) && new Date(t) > from(29 * MINUTE)));

  // 25 people nearby, each liking ten others at about 18:30 in India (13:00 UTC).
  const people = [];
  for (let i = 0; i < 25; i++) people.push(await member());
  for (const p of people) await move(p);
  const at = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() - 2, 13, 0));
  await prisma.tbl_user_like.createMany({ data: people.flatMap((p, i) => Array.from({ length: 10 }, (_, k) => ({ actor_user_id: p.id, target_user_id: people[(i + k + 1) % 25].id, created_date: at }))), skipDuplicates: true });
  await redis.del(await redis.keys('boost:busy:*'));
  const busy = (await a.get('/me/boosts/schedule?utcOffsetMinutes=330').expect(200)).body.data.suggestions;
  assert.equal(busy.basis, 'nearby');
  assert.ok(busy.times.every((t) => hourIn(t) === 18), JSON.stringify(busy.times));
});

// ─────────────────────────────────────────────── Around them

test('the app is told what is on, and staff see totals only', async () => {
  const on = (await http.get('/api/v1/config').expect(200)).body.data.features;
  assert.deepEqual([on.scheduledMessages, on.messageFilter, on.matchCollections, on.boostSchedule], [true, true, true, true]);
  const plans = await prisma.tbl_subscription_plan.findMany();
  const strip = (e) => ({ ...e, scheduledMessages: false, matchCollections: false, boostSchedule: false });
  for (const p of plans) await prisma.tbl_subscription_plan.update({ where: { plan_id: p.plan_id }, data: { entitlements: strip(p.entitlements) } });
  const off = (await http.get('/api/v1/config').expect(200)).body.data.features;
  assert.deepEqual([off.scheduledMessages, off.messageFilter, off.matchCollections, off.boostSchedule], [false, true, false, false], 'no plan has them, so the app hides them');
  for (const p of plans) await prisma.tbl_subscription_plan.update({ where: { plan_id: p.plan_id }, data: { entitlements: p.entitlements } });

  const a = await goldMember({ name: 'Secretname' });
  const c = await match(a, await member());
  await a.post(`/conversations/${c.conversationId}/scheduled`, { body: 'Private words', sendAt: from(DAY).toISOString() }).expect(201);
  await a.post('/me/collections', { name: 'Private list' }).expect(201);
  const admin = await staff();
  const { data } = (await admin.get('/extras/overview').expect(200)).body;
  const by = Object.fromEntries(data.items.map((i) => [i.key, i]));
  assert.deepEqual(by.scheduledMessages.usage[0], { label: 'Waiting', value: 1 });
  assert.ok(by.scheduledMessages.plans.includes('Gold'));
  assert.equal(by.messageFilter.plans, null);
  assert.ok(!/Private|Secretname/.test(JSON.stringify(data)));
  await (await staff('support_agent')).get('/extras/overview').expect(403);
  await http.get('/admin/v1/extras/overview').expect(401);
  await admin.put('/config/settings/messages.scheduled_enabled', { value: 2 }).expect(400);
  await admin.put('/config/settings/messages.scheduled_enabled', { value: 0 }).expect(200);
});

test('a member’s copy has all of it, and deleting the account removes it', async () => {
  const a = await goldMember();
  const b = await member();
  const c = await match(a, b);
  await boosts(a, 1);
  await a.post(`/conversations/${c.conversationId}/scheduled`, { body: 'See you Sunday', sendAt: from(DAY).toISOString() }).expect(201);
  await a.put('/safety/message-filter', { offensive: true, money: false, contact: false, words: ['golf'] }).expect(200);
  const col = (await a.post('/me/collections', { name: 'Sundays' }).expect(201)).body.data;
  await a.put(`/me/collections/${col.collectionId}/matches/${c.matchId}`, { included: true }).expect(200);
  await a.post('/me/boosts/schedule', { startAt: from(DAY).toISOString() }).expect(201);

  const copy = await collectPersonalData(a.id);
  assert.deepEqual(copy.scheduledMessages.map((m) => m.text), ['See you Sunday']);
  assert.deepEqual(copy.messageFilter.words, ['golf']);
  assert.deepEqual(copy.matchCollections.map((x) => [x.name, x.matchIds]), [['Sundays', [c.matchId.toString()]]]);
  assert.equal(copy.scheduledBoosts.length, 1);

  const r = await prisma.tbl_user_deletion_request.create({ data: { user_id: a.id, previous_status: 'active', due_at: from(-MINUTE) } });
  assert.equal(await completeDeletion(r.request_id), true);
  const mine = { where: { user_id: a.id } };
  assert.deepEqual(await Promise.all([prisma.tbl_scheduled_message.count({ where: { sender_user_id: a.id } }), prisma.tbl_message_filter.count(mine), prisma.tbl_match_collection.count(mine), prisma.tbl_boost_schedule.count(mine)]), [0, 0, 0, 0]);
});

test('names cannot be moved to another member and still be read', async () => {
  const [a, b] = [await goldMember(), await member()];
  await a.post('/me/collections', { name: 'Only mine' }).expect(201);
  const row = await prisma.tbl_match_collection.findFirst({ where: { user_id: a.id } });
  assert.throws(() => openText(row.name_enc, `match-collection:${b.id}`));
});

test('plans go back to how they were', async () => {
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'gold' }, data: { entitlements: goldBefore } });
});
