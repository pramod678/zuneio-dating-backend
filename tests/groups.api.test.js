import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { handlers } from '../src/jobs/handlers.js';
import { openText } from '../src/common/crypto.js';
import { invalidateSettings } from '../src/common/settings.js';
import { collectPersonalData, completeDeletion } from '../src/modules/account/account.service.js';
import { leaveAllGroups } from '../src/modules/groups/groups.service.js';
import { evidenceContext } from '../src/modules/safety/safety.service.js';
import { clearLimits, http, match, member, prisma, staff } from './setup/app.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const data = (res) => res.body.data;
const code = async (request, status) => (await request.expect(status)).body.error.code;
const ids = (...people) => people.map((p) => String(p.id));
const notices = (m) => prisma.tbl_notification.findMany({ where: { user_id: m.id }, orderBy: { notification_id: 'asc' } });
const soon = (hours = 48) => new Date(Date.now() + hours * HOUR).toISOString();
beforeEach(clearLimits);

async function settings(values, run) {
  for (const [setting_key, value] of Object.entries(values)) await prisma.tbl_app_setting.upsert({ where: { setting_key }, create: { setting_key, value }, update: { value } });
  invalidateSettings();
  try {
    await run();
  } finally {
    await prisma.tbl_app_setting.deleteMany({ where: { setting_key: { in: Object.keys(values) } } });
    invalidateSettings();
  }
}

async function befriend(a, b) {
  const made = data(await a.post('/me/friends/code').expect(201));
  return data(await b.post('/me/friends', { code: made.code }).expect(201));
}

/** A circle of Asha with Ravi and Meera, who both said yes. Kabir was asked and hasn't answered. */
async function circle() {
  const [asha, ravi, meera, kabir] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' }), await member({ name: 'Meera' }), await member({ name: 'Kabir' })];
  const [withRavi] = [await match(asha, ravi), await match(asha, meera), await match(asha, kabir)];
  const { id } = data(await asha.post('/groups/circles', { name: 'Sunday hikers', userIds: ids(ravi, meera, kabir) }).expect(201));
  for (const m of [ravi, meera]) await m.post(`/groups/${id}/answer`, { accept: true }).expect(200);
  return { id, asha, ravi, meera, kabir, withRavi };
}

/** Asha (with Ravi) and her friend Meera (with Kabir). */
async function double({ upTo = 'open' } = {}) {
  const [asha, ravi, meera, kabir] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' }), await member({ name: 'Meera' }), await member({ name: 'Kabir' })];
  const withRavi = await match(asha, ravi);
  await match(meera, kabir);
  await befriend(asha, meera);
  const { id } = data(await asha.post('/groups/double-dates', { friendId: String(meera.id), matchUserId: String(ravi.id) }).expect(201));
  if (upTo === 'open') {
    await meera.post(`/groups/${id}/answer`, { accept: true, withUserId: String(kabir.id) }).expect(200);
    for (const m of [ravi, kabir]) await m.post(`/groups/${id}/answer`, { accept: true }).expect(200);
  }
  return { id, asha, ravi, meera, kabir, withRavi };
}

// ─────────────────────────────────────────────── Friends

test('friends: a code works once, for a day, and says nothing when it doesn’t', async () => {
  const [a, b, c] = [await member({ name: 'Asha' }), await member({ name: 'Meera' }), await member({ name: 'Ravi' })];
  const first = data(await a.post('/me/friends/code').expect(201));
  assert.match(first.code, /^[A-Z2-9]{4}[- ][A-Z2-9]{4}$/);
  const { code: now } = data(await a.post('/me/friends/code').expect(201));
  assert.equal(await code(b.post('/me/friends', { code: first.code }), 400), 'FRIEND_CODE');
  assert.equal(await code(a.post('/me/friends', { code: now }), 400), 'FRIEND_SELF');
  assert.ok(!JSON.stringify(await prisma.tbl_friend_code.findUnique({ where: { user_id: a.id } }), (k, v) => (typeof v === 'bigint' ? String(v) : v)).includes(now.replace(/\W/g, '')));

  // Typed any way.
  const { friend } = data(await b.post('/me/friends', { code: ` ${now.toLowerCase().replace(/\W/g, '')} ` }).expect(201));
  assert.deepEqual([friend.userId, friend.name, friend.matched], [String(a.id), 'Asha', false]);
  assert.deepEqual((await notices(a)).map((n) => [n.title, n.deep_link]), [['You have a new friend on Zuneio', 'zuneio://friends']]);
  assert.equal(await code(c.post('/me/friends', { code: now }), 400), 'FRIEND_CODE');
  for (const [m, other] of [[a, b], [b, a]]) assert.deepEqual(data(await m.get('/me/friends').expect(200)).items.map((f) => f.userId), ids(other));

  const { code: again } = data(await a.post('/me/friends/code').expect(201));
  assert.equal(await code(b.post('/me/friends', { code: again }), 409), 'FRIEND_ALREADY');
  await prisma.tbl_friend_code.update({ where: { user_id: a.id }, data: { expires_at: new Date(Date.now() - 1000) } });
  assert.equal(await code(c.post('/me/friends', { code: again }), 400), 'FRIEND_CODE');

  // Someone blocked sees the same as for a wrong code.
  await a.post(`/users/${c.id}/block`).expect(200);
  const { code: third } = data(await a.post('/me/friends/code').expect(201));
  assert.equal(await code(c.post('/me/friends', { code: third }), 400), 'FRIEND_CODE');

  await b.del(`/me/friends/${a.id}`).expect(200);
  await b.del(`/me/friends/${a.id}`).expect(404);
  assert.deepEqual(data(await a.get('/me/friends')).items, []);
});

test('friends: guessing codes stops after ten tries, and two at once use a code once', async () => {
  const [a, b, c] = [await member(), await member(), await member()];
  const { code: now } = data(await a.post('/me/friends/code').expect(201));
  const tries = await Promise.all([b, c].map((m) => m.post('/me/friends', { code: now })));
  assert.deepEqual(tries.map((r) => r.status).sort(), [201, 400]);
  for (let i = 0; i < 9; i++) await b.post('/me/friends', { code: `WRONG${i}` }).expect(400);
  assert.equal(await code(b.post('/me/friends', { code: 'WRONG' }), 429), 'FRIEND_TRIES');
  await settings({ 'groups.friends_max': 1 }, async () => assert.equal(await code((tries[0].status === 201 ? b : c).post('/me/friends/code'), 409), 'FRIEND_FULL'));
});

// ─────────────────────────────────────────────── Circles

test('a circle: asking, answering, and who sees whom', async () => {
  const [asha, ravi, meera, kabir, stranger] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' }), await member({ name: 'Meera' }), await member({ name: 'Kabir' }), await member()];
  for (const m of [ravi, meera, kabir]) await match(asha, m);
  const start = (body) => asha.post('/groups/circles', body);
  assert.equal(await code(start({ name: 'Two', userIds: ids(ravi) }), 400), 'GROUP_TOO_FEW');
  assert.equal(await code(start({ name: 'Strangers', userIds: ids(ravi, stranger) }), 400), 'GROUP_NOT_MATCH');
  for (const name of [' ', 'x'.repeat(41), 'Bitches only', 'call 9876543210']) assert.equal(await code(start({ name, userIds: ids(ravi, meera) }), 400), 'GROUP_NAME', name);
  const { id } = data(await start({ name: ' Sunday  hikers ', userIds: ids(ravi, meera) }).expect(201));
  assert.ok(!(await prisma.tbl_group.findUnique({ where: { group_id: BigInt(id) } })).name_enc.includes('hikers'));

  // An invitation says who asks and how many are in it, not who.
  const [invite] = data(await ravi.get('/groups').expect(200)).invites;
  assert.deepEqual([invite.id, invite.kind, invite.role, invite.name, invite.from.name, invite.joined], [id, 'circle', 'circle', 'Sunday hikers', 'Asha', 1]);
  assert.deepEqual((await notices(ravi)).map((n) => [n.title, n.body, n.deep_link]), [['You have an invitation', 'One of your matches asks you to join a circle.', 'zuneio://groups']]);
  for (const path of ['', '/messages']) assert.equal(await code(ravi.get(`/groups/${id}${path}`), 404), 'GROUP_GONE');
  assert.equal(await code(stranger.get(`/groups/${id}`), 404), 'GROUP_GONE');
  assert.equal(await code(stranger.post(`/groups/${id}/answer`, { accept: true }), 404), 'GROUP_GONE');
  assert.equal(await code(asha.post(`/groups/${id}/messages`, { body: 'Anyone?' }), 409), 'GROUP_EMPTY');

  assert.equal(data(await ravi.post(`/groups/${id}/answer`, { accept: true }).expect(200)).joined, true);
  await ravi.post(`/groups/${id}/answer`, { accept: true }).expect(200); // twice is fine
  assert.equal((await notices(asha)).filter((n) => n.title === 'Someone said yes').length, 1);
  // Ravi doesn't learn that Meera was asked; Asha sees that she hasn't answered.
  const seen = async (m) => data(await m.get(`/groups/${id}`).expect(200));
  let r = await seen(ravi);
  assert.deepEqual([r.members.map((m) => m.name), r.waiting, r.owner, r.room, r.asked], [['Asha', 'Ravi'], 0, false, 0, []]);
  assert.ok(!JSON.stringify(r).includes(String(meera.id)));
  let o = await seen(asha);
  assert.deepEqual(o.members.map((m) => [m.name, m.joined]), [['Asha', true], ['Ravi', true], ['Meera', false]]);
  assert.deepEqual([o.waiting, o.owner, o.room], [1, true, 5]);

  // She says no: nobody else hears of it, and she isn't asked again.
  assert.equal(data(await meera.post(`/groups/${id}/answer`, { accept: false }).expect(200)).joined, false);
  o = await seen(asha);
  assert.deepEqual([o.members.map((m) => m.name), o.waiting, o.asked.sort()], [['Asha', 'Ravi'], 0, ids(asha, ravi, meera).sort()]);
  assert.equal(await code(meera.post(`/groups/${id}/answer`, { accept: true }), 404), 'GROUP_GONE');
  assert.equal(await code(asha.post(`/groups/${id}/members`, { userIds: ids(meera) }), 409), 'GROUP_ALREADY_ASKED');
  assert.equal(await code(ravi.post(`/groups/${id}/members`, { userIds: ids(asha) }), 403), 'GROUP_NOT_YOURS');
  o = data(await asha.post(`/groups/${id}/members`, { userIds: ids(kabir) }).expect(201));
  assert.equal(o.members.length, 3);

  // Taken back before an answer: the invitation is gone and the others see no trace of it.
  await asha.del(`/groups/${id}/members/${kabir.id}`).expect(200);
  assert.deepEqual(data(await kabir.get('/groups')).invites, []);
  r = data(await ravi.get(`/groups/${id}/messages`).expect(200));
  assert.deepEqual(r.items.map((m) => [m.kind, m.sender.name]), [['joined', 'Ravi']]);
});

test('how many a member starts, the size, the plan and the switch', async () => {
  const { id, asha, ravi, meera, kabir } = await circle();
  const start = (n = 2) => asha.post('/groups/circles', { name: 'More', userIds: ids(...[ravi, meera, kabir].slice(0, n)) });
  await settings({ 'groups.open_max': 1 }, async () => assert.equal(await code(start(), 409), 'GROUP_LIMIT'));
  await settings({ 'groups.circle_max': 3 }, async () => assert.equal(await code(start(3), 400), 'GROUP_TOO_MANY'));
  await settings({ 'groups.circles_enabled': 0 }, async () => {
    assert.equal(await code(start(), 403), 'GROUPS_OFF');
    assert.equal(data(await http.get('/api/v1/config').expect(200)).features.matchCircles, false);
  });
  // Two taps at once never start more than allowed.
  await settings({ 'groups.open_max': 2 }, async () => assert.deepEqual((await Promise.all([start(), start()])).map((r) => r.status).sort(), [201, 409]));
  assert.equal(data(await http.get('/api/v1/config').expect(200)).features.matchCircles, true);

  // Once the free plan doesn't have it, starting one needs a plan, and answering doesn't.
  const free = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'free' } });
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: { ...free.entitlements, matchCircles: false } } });
  try {
    assert.equal(await code(start(), 403), 'BILLING_UPGRADE_REQUIRED');
    await kabir.post(`/groups/${id}/answer`, { accept: true }).expect(200);
    await kabir.post(`/groups/${id}/messages`, { body: 'Hello' }).expect(201);
  } finally {
    await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: free.entitlements } });
  }
});

test('messages: everyone in it, safely, and only from when they joined', async () => {
  const { id, asha, ravi, meera, kabir } = await circle();
  const say = (m, body, extra) => m.post(`/groups/${id}/messages`, { body, ...extra });
  const read = async (m) => data(await m.get(`/groups/${id}/messages`).expect(200)).items.reverse();

  const sent = data(await say(asha, 'Who is free on Sunday?', { clientMessageId: 'abcdefgh-1' }).expect(201));
  assert.deepEqual([sent.message.mine, sent.message.body, sent.duplicate], [true, 'Who is free on Sunday?', false]);
  const again = data(await say(asha, 'Who is free on Sunday?', { clientMessageId: 'abcdefgh-1' }).expect(200));
  assert.deepEqual([again.message.id, again.duplicate], [sent.message.id, true]);
  assert.ok(!(await prisma.tbl_group_message.findUnique({ where: { group_message_id: BigInt(sent.message.id) } })).body_enc.includes('Sunday'));
  assert.equal(await code(say(asha, '  '), 400), 'MSG_EMPTY');
  assert.equal(await code(say(asha, 'x'.repeat(5000)), 400), 'MSG_TOO_LONG');
  assert.equal(await code(say(kabir, 'Let me in'), 404), 'GROUP_GONE');

  // One notification while it isn't read, without names or text.
  await say(asha, 'We meet at eight.').expect(201);
  const told = (await notices(ravi)).filter((n) => n.deep_link === `zuneio://group/${id}`);
  assert.deepEqual(told.map((n) => [n.title, n.body]), [['New group message', 'You have a new message in a group.']]);
  assert.equal(data(await ravi.get('/groups')).groups[0].unread, 2);
  assert.equal(data(await asha.get('/groups')).groups[0].unread, 0);
  const items = await read(ravi);
  await ravi.post(`/groups/${id}/read`, { upToMessageId: items.at(-1).id }).expect(200);
  assert.equal(data(await ravi.get('/groups')).groups[0].unread, 0);
  assert.equal((await notices(ravi)).filter((n) => n.deep_link === `zuneio://group/${id}` && !n.read_at).length, 0);
  await ravi.put(`/groups/${id}/mute`, { muted: true }).expect(200);
  await say(asha, 'Bring water.').expect(201);
  assert.equal((await notices(ravi)).filter((n) => n.deep_link === `zuneio://group/${id}` && !n.read_at).length, 0);

  // Warnings and the member's own filter, as in a chat.
  await meera.put('/safety/message-filter', { offensive: false, money: true, contact: false, words: [] }).expect(200);
  const before = (await notices(meera)).length;
  await say(ravi, 'Please send me money on gpay').expect(201);
  const [forAsha, forMeera, own] = [(await read(asha)).at(-1), (await read(meera)).at(-1), (await read(ravi)).at(-1)];
  assert.match(forAsha.warning, /never send money/);
  assert.equal(forMeera.filtered, 'money');
  assert.deepEqual([own.warning, own.filtered], [null, undefined]);
  assert.equal((await notices(meera)).length, before);
  assert.equal(data(await meera.get('/groups')).groups[0].last.filtered, 'money');

  // Someone who joins later starts with an empty page.
  await kabir.post(`/groups/${id}/answer`, { accept: true }).expect(200);
  assert.deepEqual((await read(kabir)).map((m) => m.kind), ['joined']);
  assert.equal(data(await kabir.get('/groups')).groups[0].unread, 0);

  // Taking back: own ones, for a while.
  assert.equal(await code(ravi.post(`/groups/${id}/messages/${sent.message.id}/unsend`), 403), 'MSG_DELETE_NOT_YOURS');
  await asha.post(`/groups/${id}/messages/${sent.message.id}/unsend`).expect(200);
  const gone = (await read(meera)).find((m) => m.id === sent.message.id);
  assert.deepEqual([gone.unsent, gone.body], [true, null]);
  const old = data(await say(asha, 'Old news').expect(201)).message.id;
  await prisma.tbl_group_message.update({ where: { group_message_id: BigInt(old) }, data: { created_date: new Date(Date.now() - 30 * DAY) } });
  assert.equal(await code(asha.post(`/groups/${id}/messages/${old}/unsend`), 409), 'MSG_UNSEND_EXPIRED');

  // Pages.
  const page = data(await asha.get(`/groups/${id}/messages?limit=2`).expect(200));
  assert.equal(page.items.length, 2);
  const next = data(await asha.get(`/groups/${id}/messages?limit=2&cursor=${page.nextCursor}`).expect(200));
  assert.ok(BigInt(next.items[0].id) < BigInt(page.items[1].id));
});

test('leaving, taking someone out, unmatching and blocking', async () => {
  const names = async (m, id) => data(await m.get(`/groups/${id}`).expect(200)).members.map((x) => x.name);
  const one = await circle();
  // Ravi leaves: the others read it, and the circle goes on.
  assert.equal(data(await one.ravi.post(`/groups/${one.id}/leave`).expect(200)).ended, false);
  assert.deepEqual(await names(one.meera, one.id), ['Asha', 'Meera']);
  assert.equal(data(await one.meera.get(`/groups/${one.id}/messages`)).items[0].kind, 'left');
  assert.equal(await code(one.ravi.get(`/groups/${one.id}`), 404), 'GROUP_GONE');
  assert.equal(await code(one.meera.del(`/groups/${one.id}/members/${one.asha.id}`), 403), 'GROUP_NOT_YOURS');
  await one.asha.del(`/groups/${one.id}/members/${one.asha.id}`).expect(404);
  await one.asha.del(`/groups/${one.id}/members/${one.meera.id}`).expect(200);
  assert.deepEqual(data(await one.meera.get('/groups')).groups, []);
  // Its owner leaves: it ends for all, also for someone who hasn't answered.
  const two = await circle();
  assert.equal(data(await two.asha.post(`/groups/${two.id}/leave`).expect(200)).ended, true);
  for (const m of [two.asha, two.ravi, two.kabir]) assert.deepEqual(data(await m.get('/groups')), { groups: [], invites: [] });
  assert.equal((await notices(two.ravi)).at(-1).title, 'A circle has ended');
  assert.ok(!(await notices(two.kabir)).some((n) => n.title === 'A circle has ended'));

  // Without the match, a member is no longer in the circle.
  const three = await circle();
  await three.ravi.post(`/matches/${three.withRavi.matchId}/unmatch`).expect(200);
  assert.deepEqual(await names(three.asha, three.id), ['Asha', 'Meera', 'Kabir']);
  // One member blocks another: the one who blocks is out. Asha sees only that they left.
  const four = await circle();
  await four.ravi.post(`/users/${four.meera.id}/block`).expect(200);
  assert.deepEqual(await names(four.meera, four.id), ['Asha', 'Meera']);
  // The owner blocks: the other is out.
  await four.asha.post(`/users/${four.meera.id}/block`).expect(200);
  assert.equal(await code(four.meera.get(`/groups/${four.id}`), 404), 'GROUP_GONE');
  // Someone asked, who is blocked by a member, can't join, and isn't told why.
  const five = await circle();
  await five.ravi.post(`/users/${five.kabir.id}/block`).expect(200);
  assert.deepEqual(await names(five.ravi, five.id), ['Asha', 'Ravi', 'Meera']);
  assert.deepEqual([await code(five.kabir.post(`/groups/${five.id}/answer`, { accept: true }), 403)], ['GROUP_CANT_JOIN']);
  // A ban takes a member out of everything.
  await leaveAllGroups(five.asha.id);
  assert.equal(await code(five.ravi.get(`/groups/${five.id}`), 404), 'GROUP_GONE');
});

// ─────────────────────────────────────────────── Double dates

test('a double date opens once all four said yes', async () => {
  const { id, asha, ravi, meera, kabir } = await double({ upTo: 'asked' });
  const role = async (m) => data(await m.get('/groups')).invites.map((i) => [i.kind, i.role, i.from.name, i.joined]);
  assert.deepEqual(await role(meera), [['double_date', 'friend', 'Asha', 1]]);
  assert.deepEqual(await role(ravi), [['double_date', 'match', 'Asha', 1]]);
  let d = data(await asha.get(`/groups/${id}`).expect(200));
  assert.deepEqual([d.status, d.waiting, d.members.map((m) => [m.name, m.side, m.joined])], ['forming', 3, [['Asha', 1, true], ['Ravi', 1, false], ['Meera', 2, false]]]);
  assert.equal(await code(asha.post(`/groups/${id}/messages`, { body: 'Hello' }), 409), 'GROUP_FORMING');
  assert.equal(await code(asha.post(`/groups/${id}/plans`, { activity: 'coffee', startsAt: soon() }), 409), 'GROUP_FORMING');

  // The friend brings a match of their own.
  const yes = (m, withUserId) => m.post(`/groups/${id}/answer`, { accept: true, ...(withUserId ? { withUserId } : {}) });
  assert.equal(await code(yes(meera), 400), 'GROUP_BRING');
  assert.equal(await code(yes(meera, String(ravi.id)), 400), 'GROUP_NOT_MATCH');
  await match(meera, ravi);
  assert.equal(await code(yes(meera, String(ravi.id)), 400), 'GROUP_BRING_OTHER');
  await yes(meera, String(kabir.id)).expect(200);
  assert.deepEqual(await role(kabir), [['double_date', 'match', 'Meera', 2]]);
  // Asha sees her friend, and not yet who comes along.
  d = data(await asha.get(`/groups/${id}`));
  assert.deepEqual([d.waiting, d.members.map((m) => m.name)], [2, ['Asha', 'Meera', 'Ravi']]);
  assert.ok(!JSON.stringify(d).includes('Kabir'));
  await yes(kabir).expect(200);
  await yes(ravi).expect(200);
  d = data(await ravi.get(`/groups/${id}`).expect(200));
  assert.deepEqual([d.status, d.waiting, d.members.length], ['open', 0, 4]);
  for (const m of [asha, meera, kabir]) assert.equal((await notices(m)).at(-1).title, 'Your double date is on');
  await ravi.post(`/groups/${id}/messages`, { body: 'Hi all' }).expect(201);
  // Photos only a match may see clearly stay blurred for the others.
  assert.deepEqual(d.members.map((m) => [m.name, m.matched]), [['Asha', true], ['Meera', true], ['Kabir', false], ['Ravi', false]]);

  // Anyone leaving ends it.
  assert.equal(data(await kabir.post(`/groups/${id}/leave`).expect(200)).ended, true);
  assert.equal(await code(asha.get(`/groups/${id}`), 404), 'GROUP_GONE');
  assert.equal((await notices(asha)).at(-1).title, 'A double date is off');
  assert.notEqual((await notices(kabir)).at(-1).title, 'A double date is off');
});

test('a double date needs a friend and a match, and a no or a week without an answer ends it', async () => {
  const [asha, ravi, meera] = [await member(), await member(), await member()];
  const start = (friend, other) => asha.post('/groups/double-dates', { friendId: String(friend.id), matchUserId: String(other.id) });
  await match(asha, ravi);
  assert.equal(await code(start(meera, ravi), 400), 'GROUP_NOT_FRIEND');
  await befriend(asha, meera);
  assert.equal(await code(start(meera, meera), 400), 'GROUP_SAME');
  const stranger = await member();
  assert.equal(await code(start(meera, stranger), 400), 'GROUP_NOT_MATCH');

  const no = await double({ upTo: 'asked' });
  await no.ravi.post(`/groups/${no.id}/answer`, { accept: false }).expect(200);
  assert.equal(await code(no.asha.get(`/groups/${no.id}`), 404), 'GROUP_GONE');
  assert.deepEqual(data(await no.meera.get('/groups')).invites, []);
  assert.deepEqual([(await notices(no.asha)).at(-1).title, (await notices(no.asha)).at(-1).body], ['A double date is off', 'It won’t go ahead. You can plan another one any time.']);

  const late = await double({ upTo: 'asked' });
  await prisma.tbl_group.update({ where: { group_id: BigInt(late.id) }, data: { created_date: new Date(Date.now() - 8 * DAY) } });
  await handlers['visits.sweep']();
  assert.equal(await code(late.asha.get(`/groups/${late.id}`), 404), 'GROUP_GONE');

  // Unmatching or blocking ends one that is on.
  const un = await double();
  await un.asha.post(`/matches/${un.withRavi.matchId}/unmatch`).expect(200);
  assert.equal(await code(un.kabir.get(`/groups/${un.id}`), 404), 'GROUP_GONE');
  const bl = await double();
  await bl.kabir.post(`/users/${bl.asha.id}/block`).expect(200);
  assert.equal(await code(bl.meera.get(`/groups/${bl.id}`), 404), 'GROUP_GONE');
  // Friends no longer: the one who was asked can't say yes to it.
  const ex = await double({ upTo: 'asked' });
  await ex.meera.del(`/me/friends/${ex.asha.id}`).expect(200);
  assert.equal(await code(ex.meera.post(`/groups/${ex.id}/answer`, { accept: true, withUserId: String(ex.kabir.id) }), 404), 'GROUP_GONE');
});

// ─────────────────────────────────────────────── Plans

test('a plan: one at a time, who comes, a reminder and the emergency button', async () => {
  const { id, asha, ravi, meera, kabir } = await circle();
  const propose = (m, body) => m.post(`/groups/${id}/plans`, { activity: 'walk', startsAt: soon(), place: 'Riverfront gate', note: 'Wear good shoes', ...body });
  assert.equal(await code(propose(ravi, { startsAt: soon(-1) }), 400), 'DATE_IN_PAST');
  assert.equal(await code(propose(ravi, { startsAt: soon(24 * 100) }), 400), 'DATE_TOO_FAR');
  await propose(ravi, { activity: 'video' }).expect(400);
  await propose(ravi, { place: 'x'.repeat(1500) }).expect(400);
  const { plan } = data(await propose(ravi).expect(201));
  assert.deepEqual([plan.activity, plan.place, plan.note, plan.mine, plan.coming.map((p) => p.name), plan.answer, plan.canCallOff], ['walk', 'Riverfront gate', 'Wear good shoes', true, ['Ravi'], true, true]);
  assert.ok(!(await prisma.tbl_group_plan.findUnique({ where: { plan_id: BigInt(plan.id) } })).details_enc.includes('Riverfront'));
  assert.equal(await code(propose(asha), 409), 'GROUP_PLAN_THERE');
  assert.deepEqual([(await notices(asha)).at(-1).title, (await notices(meera)).at(-1).title], ['New plan in a group', 'New plan in a group']);
  assert.equal(data(await meera.get('/groups')).groups[0].plan.activity, 'walk');
  assert.equal(data(await meera.get('/groups')).groups[0].last.kind, 'plan');

  const answer = (m, coming) => m.put(`/groups/${id}/plans/${plan.id}/answer`, { coming });
  await answer(asha, true).expect(200);
  await answer(meera, true).expect(200);
  const d = data(await answer(meera, false).expect(200)).plan;
  assert.deepEqual([d.coming.map((p) => p.name).sort(), d.notComing.map((p) => p.name), d.answer], [['Asha', 'Ravi'], ['Meera'], false]);
  assert.equal(await code(answer(kabir, true), 404), 'GROUP_GONE');
  assert.equal(await code(meera.del(`/groups/${id}/plans/${plan.id}`), 403), 'GROUP_PLAN_NOT_YOURS');

  // An hour before: those who come, once.
  const starts = new Date(Date.now() + 40 * 60_000);
  await prisma.tbl_group_plan.update({ where: { plan_id: BigInt(plan.id) }, data: { starts_at: starts } });
  for (let i = 0; i < 2; i++) await handlers['dates.sweep']();
  const reminded = async (m) => (await notices(m)).filter((n) => n.title === 'Your plan is coming up').length;
  assert.deepEqual([await reminded(asha), await reminded(ravi), await reminded(meera)], [1, 1, 0]);
  const now = async (m) => data(await m.get('/safety/date-now').expect(200)).date;
  assert.deepEqual(await now(asha), { planId: `group-${plan.id}`, activity: 'walk', place: 'Riverfront gate', startsAt: starts.toISOString(), withName: null });
  assert.equal(await now(meera), null);
  // Also for someone who left the group on the way.
  await ravi.post(`/groups/${id}/leave`).expect(200);
  assert.ok(await now(ravi));
  assert.deepEqual(data(await asha.get(`/groups/${id}`)).plan.coming.map((p) => p.name), ['Asha']);

  await asha.del(`/groups/${id}/plans/${plan.id}`).expect(200);
  assert.equal(data(await asha.get(`/groups/${id}`)).plan, null);
  assert.equal(await now(asha), null);
  assert.equal((await notices(meera)).at(-1).title, 'A plan was called off');
  assert.equal(await code(answer(asha, true), 404), 'GROUP_PLAN_GONE');
  await propose(asha, { place: null, note: null }).expect(201);
});

// ─────────────────────────────────────────────── Reports, the member's data, deletion, staff

test('a report from a group copies what was written for the safety team', async () => {
  const { id, asha, ravi, meera, kabir } = await circle();
  await meera.post(`/groups/${id}/messages`, { body: 'Nice to meet you' }).expect(201);
  const bad = data(await ravi.post(`/groups/${id}/messages`, { body: 'You are all idiots' }).expect(201)).message.id;
  const report = (m, who, contentRef) => m.post('/reports', { reportedUserId: String(who.id), contentType: 'group', contentRef, reasonCode: 'harassment' });
  await report(asha, meera, `message:${bad}`).expect(404);
  await report(kabir, ravi, `message:${bad}`).expect(404);
  await report(asha, ravi, 'anything').expect(400);
  await ravi.post(`/groups/${id}/messages/${bad}/unsend`).expect(200);
  await asha.post(`/groups/${id}/leave`).expect(200); // the circle is over
  const { referenceCode } = data(await report(asha, ravi, `message:${bad}`).expect(201));
  const row = await prisma.tbl_user_report.findUnique({ where: { reference_code: referenceCode } });
  const evidence = JSON.parse(openText(row.evidence_enc, evidenceContext(referenceCode)));
  assert.deepEqual(evidence.map((e) => [e.from, e.reported, e.text]), [['someone else', false, 'Nice to meet you'], ['reported', true, 'You are all idiots']]);
  // The one who started it, by the name of the circle.
  const other = data(await report(meera, asha, `group:${id}`).expect(201)).referenceCode;
  const named = JSON.parse(openText((await prisma.tbl_user_report.findUnique({ where: { reference_code: other } })).evidence_enc, evidenceContext(other)));
  assert.match(named[0].text, /Sunday hikers/);
});

test('in the member’s data, gone with the account, and deleted a month after the end', async () => {
  const { id, asha, ravi, meera } = await circle();
  await befriend(ravi, meera);
  await ravi.post(`/groups/${id}/messages`, { body: 'I was here' }).expect(201);
  await ravi.post(`/groups/${id}/plans`, { activity: 'coffee', startsAt: soon() }).expect(201);
  const mine = JSON.parse(JSON.stringify((await collectPersonalData(ravi.id)).friendsAndGroups));
  assert.deepEqual([mine.friends[0].memberId, mine.groups[0].kind, mine.groups[0].status, mine.messages[0].text, mine.plans[0].activity, mine.answers[0].coming], [String(meera.id), 'circle', 'joined', 'I was here', 'coffee', true]);
  assert.ok(!('name' in mine.groups[0]));
  assert.equal((await collectPersonalData(asha.id)).friendsAndGroups.groups[0].name, 'Sunday hikers');

  const request = await prisma.tbl_user_deletion_request.create({ data: { user_id: ravi.id, previous_status: 'active', due_at: new Date(Date.now() - 1000) } });
  assert.equal(await completeDeletion(request.request_id), true);
  assert.equal(await completeDeletion(request.request_id), false);
  assert.deepEqual(data(await asha.get(`/groups/${id}`)).members.map((m) => m.name), ['Asha', 'Meera', 'Kabir']);
  assert.deepEqual(data(await asha.get(`/groups/${id}/messages`)).items.map((m) => m.kind), ['joined']);
  assert.deepEqual(data(await meera.get('/me/friends')).items, []);
  for (const [table, where] of [['tbl_group_member', { user_id: ravi.id }], ['tbl_group_message', { sender_user_id: ravi.id }], ['tbl_group_plan', { proposed_by: ravi.id }]]) assert.equal(await prisma[table].count({ where }), 0, table);

  await asha.post(`/groups/${id}/leave`).expect(200);
  await handlers['visits.sweep']();
  assert.equal(await prisma.tbl_group.count({ where: { group_id: BigInt(id) } }), 1);
  await prisma.tbl_group.update({ where: { group_id: BigInt(id) }, data: { ended_at: new Date(Date.now() - 31 * DAY) } });
  await handlers['visits.sweep']();
  assert.equal(await prisma.tbl_group_message.count({ where: { group_id: BigInt(id) } }), 0);
});

test('staff see totals, and signing in is needed', async () => {
  await circle();
  const admin = await staff();
  const rows = data(await admin.get('/extras/overview').expect(200)).items.filter((r) => ['matchCircles', 'doubleDate'].includes(r.key));
  assert.deepEqual(rows.map((r) => r.name), ['Match Circles', 'Double Date']);
  assert.ok(rows[0].usage.find((u) => u.label === 'Going on now').value >= 1);
  for (const path of ['/groups', '/me/friends']) await http.get(`/api/v1${path}`).expect(401);
});
