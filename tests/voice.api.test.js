import http from 'node:http';
import { once } from 'node:events';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { io as connect } from 'socket.io-client';
import { invalidateSettings } from '../src/common/settings.js';
import { issueSession } from '../src/modules/auth/auth.service.js';
import { attachRealtime, closeRealtime } from '../src/realtime/socket.js';
import { clearLimits, http as api, match, member, prisma, redis, staff } from './setup/app.js';

const data = (r) => r.body.data;
const code = (r) => r.body.error.code;
const names = (people) => people.map((p) => p.userId);
const ids = (...people) => people.map((p) => String(p.id));
const SDP = ['v=0', 'o=- 1 1 IN IP4 192.168.1.20', 's=-', 'c=IN IP4 192.168.1.20', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=rtpmap:111 opus/48000/2', 'a=candidate:1 1 udp 2122260223 192.168.1.20 54321 typ host', ''].join('\r\n');

let gateway;
let freePlan;
const sockets = [];
const setting = async (key, value) => {
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value }, update: { value } });
  invalidateSettings();
};

before(async () => {
  freePlan = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'free' } });
  gateway = http.createServer().listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  attachRealtime(gateway);
});
after(async () => {
  for (const s of sockets) s.disconnect();
  await closeRealtime();
  gateway.close();
  gateway.closeAllConnections();
});
beforeEach(async () => {
  await clearLimits();
  const keys = [...(await redis.keys('voice:*')), ...(await redis.keys('count:voice:*'))];
  if (keys.length) await redis.del(keys);
  await setting('groups.voice_enabled', 1);
  await setting('groups.voice_max', 6);
  await setting('calls.enabled', 1);
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: freePlan.entitlements } });
});

/** Asha's circle with Ravi and Meera in it. Kabir was asked and hasn't answered; Zoya has nothing to do with it. */
async function circle() {
  const [asha, ravi, meera, kabir, zoya] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' }), await member({ name: 'Meera' }), await member({ name: 'Kabir' }), await member({ name: 'Zoya' })];
  for (const m of [ravi, meera, kabir]) await match(asha, m);
  const { id } = data(await asha.post('/groups/circles', { name: 'Sunday hikers', userIds: ids(ravi, meera, kabir) }).expect(201));
  for (const m of [ravi, meera]) await m.post(`/groups/${id}/answer`, { accept: true }).expect(200);
  return { id, path: `/groups/${id}/voice`, asha, ravi, meera, kabir, zoya };
}

/** What arrives on a member's phone: `next(event)` is the next one of that kind. */
async function phone(m) {
  const socket = connect(`http://127.0.0.1:${gateway.address().port}`, { path: '/realtime', auth: { token: m.token }, transports: ['websocket'], reconnection: false });
  sockets.push(socket);
  const got = [];
  const waiting = [];
  socket.onAny((event, payload) => {
    const i = waiting.findIndex((w) => w.event === event);
    if (i >= 0) waiting.splice(i, 1)[0].resolve(payload);
    else got.push({ event, payload });
  });
  await once(socket, 'connect');
  return {
    all: (event) => got.filter((g) => g.event === event).map((g) => g.payload),
    clear: () => got.splice(0),
    next: (event) => {
      const i = got.findIndex((g) => g.event === event);
      if (i >= 0) return Promise.resolve(got.splice(i, 1)[0].payload);
      return Promise.race([new Promise((resolve) => waiting.push({ event, resolve })), new Promise((_, reject) => setTimeout(() => reject(new Error(`no ${event}`)), 3000).unref())]);
    },
  };
}
const pause = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const join = async (m, path, body = {}) => data(await m.post(path, body).expect(201));
const room = async (m, path) => data(await m.get(path).expect(200));
/** As if this member's phone had last been heard of `seconds` ago. */
async function silence(id, m, seconds) {
  const p = JSON.parse(await redis.hget(`voice:${id}`, String(m.id)));
  await redis.hset(`voice:${id}`, String(m.id), JSON.stringify({ ...p, at: p.at - seconds * 1000 }));
}
/** The same member on another phone. */
async function second(m) {
  const { accessToken } = await issueSession(m.id);
  return { id: m.id, token: accessToken, post: (path, body) => api.post(`/api/v1${path}`).set('Authorization', `Bearer ${accessToken}`).send(body) };
}

test('opening a room, joining it and leaving it, and everyone in the circle sees who is there', async () => {
  const { id, path, asha, ravi, meera } = await circle();
  const meeras = await phone(meera);
  assert.deepEqual(await room(asha, path), { available: true, canStart: true, max: 6, rev: 0, people: [] });

  const first = await join(asha, path);
  assert.deepEqual(names(first.people), ids(asha));
  assert.equal(first.people[0].mic, false, 'the microphone is off unless the app says otherwise');
  assert.equal(first.me, first.people[0].key);
  assert.equal(first.hereSeconds, 20);
  assert.ok(Array.isArray(first.iceServers) && first.iceTransportPolicy);
  const seen = await meeras.next('voice:state');
  assert.equal(seen.groupId, id);
  assert.deepEqual(Object.keys(seen.people[0]).sort(), ['joinedAt', 'key', 'mic', 'userId'], 'nothing about the phone');

  const then = await join(ravi, path, { mic: true });
  assert.deepEqual(names(then.people), ids(asha, ravi), 'in the order they came');
  assert.equal(then.people[1].mic, true);
  const both = await meeras.next('voice:state');
  assert.deepEqual(names(both.people), ids(asha, ravi));
  assert.ok(both.rev > seen.rev, 'each is newer than the last');
  assert.equal(both.rev, then.rev);
  assert.deepEqual(names((await room(meera, path)).people), ids(asha, ravi));

  assert.deepEqual(data(await asha.post(`${path}/leave`).expect(200)), { left: true });
  assert.deepEqual(names((await meeras.next('voice:state')).people), ids(ravi));
  assert.deepEqual(data(await asha.post(`${path}/leave`).expect(200)), { left: false });
  await ravi.post(`${path}/leave`).expect(200);
  assert.deepEqual((await meeras.next('voice:state')).people, []);
  assert.equal(await redis.exists(`voice:${id}`), 0, 'nothing is kept of a room nobody is in');
});

test('only people in the circle: not those who were asked, not strangers', async () => {
  const { path, asha, kabir, zoya } = await circle();
  const { me } = await join(asha, path);
  for (const m of [kabir, zoya]) {
    assert.equal(code(await m.get(path).expect(404)), 'GROUP_GONE');
    assert.equal(code(await m.post(path, {}).expect(404)), 'GROUP_GONE');
    assert.equal(code(await m.post(`${path}/here`, { mic: true }).expect(404)), 'GROUP_GONE');
    assert.equal(code(await m.post(`${path}/signal`, { to: String(asha.id), key: me, n: 0, type: 'offer', sdp: SDP }).expect(409)), 'VOICE_NOT_IN');
  }
});

test('offers, answers and candidates go to that one phone only, with who they are from', async () => {
  const { id, path, asha, ravi, meera } = await circle();
  const [a, r, m] = [await phone(asha), await phone(ravi), await phone(meera)];
  const [ashas, ravis] = [await join(asha, path), await join(ravi, path)];
  await join(meera, path);
  const toAsha = { to: String(asha.id), key: ashas.me, n: 3 };

  assert.deepEqual(data(await ravi.post(`${path}/signal`, { ...toAsha, type: 'offer', sdp: SDP }).expect(200)), { passed: true });
  const offer = await a.next('voice:signal');
  assert.deepEqual({ ...offer, sdp: null }, { groupId: id, from: String(ravi.id), key: ravis.me, n: 3, type: 'offer', sdp: null });
  assert.ok(offer.sdp.includes('opus/48000/2'));

  await asha.post(`${path}/signal`, { to: String(ravi.id), key: ravis.me, n: 3, type: 'answer', sdp: SDP }).expect(200);
  assert.equal((await r.next('voice:signal')).type, 'answer');
  const candidate = { candidate: 'candidate:1 1 udp 41885439 203.0.113.5 50000 typ relay raddr 0.0.0.0 rport 0', sdpMid: '0', sdpMLineIndex: 0 };
  await asha.post(`${path}/signal`, { to: String(ravi.id), key: ravis.me, n: 3, type: 'candidates', candidates: [candidate] }).expect(200);
  assert.equal((await r.next('voice:signal')).candidates.length, 1);
  await pause();
  assert.deepEqual(m.all('voice:signal'), [], 'the others in the room get none of it');

  // Not to oneself, to someone who isn't there, or to an earlier visit of theirs.
  for (const bad of [{ to: String(ravi.id), key: ravis.me }, { to: '999999999', key: ashas.me }, { to: String(asha.id), key: 'an-old-visit' }]) {
    assert.equal(code(await ravi.post(`${path}/signal`, { ...toAsha, ...bad, type: 'offer', sdp: SDP }).expect(404)), 'VOICE_GONE');
  }
  for (const bad of [{ type: 'state', micOn: true }, { type: 'offer' }, { type: 'offer', sdp: 'x'.repeat(30_001) }, { type: 'candidates', candidates: [] }, { type: 'offer', sdp: SDP, extra: 1 }]) {
    await ravi.post(`${path}/signal`, { ...toAsha, ...bad }).expect(400);
  }
});

test('whoever goes silent is out, and the phone that says "here" learns it', async () => {
  const { id, path, asha, ravi, meera } = await circle();
  await join(asha, path);
  await join(ravi, path);
  const meeras = await phone(meera);
  await silence(id, asha, 55);
  assert.deepEqual(names((await room(meera, path)).people), ids(ravi));
  assert.deepEqual(names(data(await ravi.post(`${path}/here`, { mic: false }).expect(200)).people), ids(ravi));
  assert.deepEqual(names((await meeras.next('voice:state')).people), ids(ravi), 'and everyone is told once');
  assert.equal(code(await asha.post(`${path}/here`, { mic: false }).expect(409)), 'VOICE_NOT_IN');

  meeras.clear();
  await ravi.post(`${path}/here`, { mic: false }).expect(200);
  await pause();
  assert.deepEqual(meeras.all('voice:state'), [], 'nothing changed, nothing is sent');
  await ravi.post(`${path}/here`, { mic: true }).expect(200);
  assert.equal((await meeras.next('voice:state')).people[0].mic, true);
  assert.deepEqual(names((await join(asha, path)).people), ids(ravi, asha), 'back, after the others');
});

test('one phone and one room at a time', async () => {
  const { id, path, asha, ravi } = await circle();
  const first = await join(asha, path);
  const tablet = await second(asha);
  const taken = await join(tablet, path);
  assert.notEqual(taken.me, first.me);
  assert.deepEqual(names(taken.people), ids(asha));
  assert.equal(code(await asha.post(`${path}/here`, { mic: true }).expect(409)), 'VOICE_NOT_IN');
  assert.deepEqual(data(await asha.post(`${path}/leave`).expect(200)), { left: false }, 'the first phone can’t end it for the second');

  const omar = await member({ name: 'Omar' });
  await match(ravi, omar);
  const other = data(await ravi.post('/groups/circles', { name: 'Chess', userIds: ids(asha, omar) }).expect(201)).id;
  await asha.post(`/groups/${other}/answer`, { accept: true }).expect(200);
  await join(tablet, `/groups/${other}/voice`);
  assert.equal(await redis.hexists(`voice:${id}`, String(asha.id)), 0);
  assert.deepEqual(names((await room(ravi, path)).people), []);
});

test('it has space for a few, and two who come at once can’t share the last place', async () => {
  const { path, asha, ravi, meera } = await circle();
  await setting('groups.voice_max', 2);
  await join(asha, path);
  const results = await Promise.all([ravi.post(path, {}), meera.post(path, {})]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  assert.equal(code(results.find((r) => r.status === 409)), 'VOICE_FULL');
  assert.equal((await room(asha, path)).people.length, 2);
  await join(asha, path); // coming back to one's own place is always possible
});

test('opening one can need a plan; joining others never does', async () => {
  const { path, asha, ravi } = await circle();
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: { ...freePlan.entitlements, voiceRooms: false } } });
  assert.equal((await room(asha, path)).canStart, false);
  assert.equal(code(await asha.post(path, {}).expect(403)), 'BILLING_UPGRADE_REQUIRED');
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: freePlan.entitlements } });
  await join(ravi, path);
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: { ...freePlan.entitlements, voiceRooms: false } } });
  assert.equal((await join(asha, path)).people.length, 2);
});

test('off when staff switch it or calls off; and staff see how often rooms were opened, not by whom', async () => {
  const { path, asha, ravi } = await circle();
  await join(asha, path);
  await join(ravi, path);
  const admin = await staff();
  const row = data(await admin.get('/extras/overview').expect(200)).items.find((r) => r.key === 'voiceRooms');
  assert.deepEqual(row.usage, [{ label: 'Rooms opened', value: 1 }]);
  for (const key of ['groups.voice_enabled', 'calls.enabled']) {
    await setting(key, 0);
    assert.equal((await room(ravi, path)).available, false);
    assert.equal(code(await ravi.post(path, {}).expect(403)), 'VOICE_OFF');
    await setting(key, 1);
  }
});

test('the others hear once an hour that someone is talking, without a name; a muted group stays silent', async () => {
  const { path, asha, ravi, meera, kabir } = await circle();
  await meera.put(path.replace('/voice', '/mute'), { muted: true }).expect(200);
  const told = async (m) => (await prisma.tbl_notification.findMany({ where: { user_id: m.id } })).filter((x) => x.title === 'A voice room is open');
  await join(asha, path);
  const [n] = await told(ravi);
  assert.equal(n.deep_link, `zuneio://group/${path.split('/')[2]}`);
  assert.ok(!/Asha|Sunday/.test(`${n.title} ${n.body}`));
  await asha.post(`${path}/leave`).expect(200);
  await join(asha, path);
  assert.equal((await told(ravi)).length, 1);
  for (const m of [asha, meera, kabir]) assert.equal((await told(m)).length, 0);
});

test('not during a call, and out of the room when out of the circle, restricted, or when the circle ends', async () => {
  const { id, path, asha, ravi, meera } = await circle();
  const meeras = await phone(meera);
  for (const m of [asha, ravi, meera]) await join(m, path);
  await asha.del(`/groups/${id}/members/${ravi.id}`).expect(200);
  meeras.clear();
  assert.deepEqual(names((await room(meera, path)).people), ids(asha, meera));
  assert.equal(code(await ravi.post(`${path}/signal`, { to: String(asha.id), key: 'k', n: 0, type: 'offer', sdp: SDP }).expect(409)), 'VOICE_NOT_IN');

  const admin = await staff();
  await admin.post(`/users/${meera.id}/enforcement`, { actionType: 'temporary_restriction', reasonCode: 'harassment', notes: 'Test of the voice room', durationHours: 24 }).expect(201);
  assert.deepEqual(names((await room(asha, path)).people), ids(asha));
  await asha.post(`/groups/${id}/leave`).expect(200);
  assert.equal(await redis.exists(`voice:${id}`), 0);

  const c = await match(ravi, meera);
  const next = await circle();
  await prisma.tbl_call.create({ data: { conversation_id: c.conversationId, caller_user_id: next.asha.id, callee_user_id: meera.id, media: 'audio', status: 'active', answered_at: new Date(), caller_session_id: 1n, caller_seen_at: new Date(), callee_seen_at: new Date() } });
  assert.equal(code(await next.asha.post(next.path, {}).expect(409)), 'VOICE_ON_CALL');
});
