import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { invalidateSettings } from '../src/common/settings.js';
import { videoIdOf, videoTitle } from '../src/modules/pair/watch.service.js';
import { clearLimits, http, match, member, prisma, redis, staff } from './setup/app.js';

const ID = 'dQw4w9WgXcQ';
const OTHER = 'aqz-KE-bpKQ';
const link = (id = ID) => `https://youtu.be/${id}?si=tracking`;
const data = (r) => r.body.data;
const code = (r) => r.body.error.code;
const realFetch = globalThis.fetch;
/** What YouTube answers, and what it was asked. */
let youtube;
let asked;
let freePlan;

const setting = async (key, value) => {
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value }, update: { value } });
  invalidateSettings();
};

before(async () => {
  freePlan = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'free' } });
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://www.youtube.com/oembed')) return realFetch(url, init);
    asked.push(String(url));
    if (youtube instanceof Error) throw youtube;
    return youtube;
  };
});
after(() => {
  globalThis.fetch = realFetch;
});
beforeEach(async () => {
  await clearLimits();
  asked = [];
  youtube = { ok: true, status: 200, json: async () => ({ title: 'Big Buck Bunny‮', author_name: 'Blender' }) };
  for (const pattern of ['watch:*', 'pair:told:*']) {
    const keys = await redis.keys(pattern);
    if (keys.length) await redis.del(keys);
  }
  await setting('pair.watch_enabled', 1);
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: freePlan.entitlements } });
});

async function pair() {
  const [a, b] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' })];
  const c = await match(a, b);
  return { a, b, c, path: `/conversations/${c.conversationId}` };
}
const on = async (m, path) => data(await m.get(`${path}/watch`).expect(200)).state;
const put = async (m, path, id) => data(await m.post(`${path}/watch`, { link: link(id) }).expect(201)).state;
const control = async (m, path, body) => data(await m.post(`${path}/watch/control`, { videoId: ID, ...body }).expect(200)).state;
const here = (m, path, value) => m.post(`${path}/watch/here`, { here: value }).expect(200);
/** As if everything so far had happened `seconds` ago. */
const age = async (c, seconds) => {
  const key = `watch:${c.conversationId}`;
  const raw = await redis.hgetall(key);
  for (const [k, v] of Object.entries(raw)) if (k === 'at' || k.startsWith('here:')) await redis.hset(key, k, String(Number(v) - seconds * 1000));
};

test('the id from each of YouTube’s own links, and nothing else', () => {
  for (const ok of [`https://www.youtube.com/watch?v=${ID}&list=PL1&t=5s`, `youtube.com/watch?v=${ID}`, `http://m.youtube.com/watch?v=${ID}`, link(), `https://www.youtube.com/shorts/${ID}`, `https://youtube.com/live/${ID}?feature=share`, `https://music.youtube.com/watch?v=${ID}`]) assert.equal(videoIdOf(ok), ID, ok);
  for (const bad of ['hello', 'https://vimeo.com/123456789', `https://youtube.com.evil.example/watch?v=${ID}`, `https://evil.example/?u=youtube.com/watch?v=${ID}`, 'https://www.youtube.com/watch?v=short', 'https://www.youtube.com/@channel', `https://www.youtube.com:8443/watch?v=${ID}`, `https://me@youtu.be/${ID}`, 'javascript:alert(1)']) {
    assert.throws(() => videoIdOf(bad), (e) => e.code === 'WATCH_LINK_UNKNOWN', bad);
  }
});

test('YouTube is asked for the name only, and decides what can be shown', async () => {
  assert.equal(await videoTitle(ID), 'Big Buck Bunny');
  assert.deepEqual(asked, [`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${ID}`)}`]);
  youtube = { ok: false, status: 401 };
  await assert.rejects(videoTitle(ID), (e) => e.code === 'WATCH_NOT_ALLOWED');
  youtube = { ok: false, status: 404 };
  await assert.rejects(videoTitle(ID), (e) => e.code === 'WATCH_NOT_FOUND');
  // Not there at the moment: the video still goes on, without its name.
  youtube = { ok: false, status: 503 };
  assert.equal(await videoTitle(ID), null);
  youtube = new Error('timeout');
  assert.equal(await videoTitle(ID), null);
});

test('one puts a video on, the other hears about it once, and both see the same', async () => {
  const { a, b, path } = await pair();
  assert.deepEqual(data(await a.get(`${path}/watch`).expect(200)), { available: true, state: null });
  const mine = await put(a, path);
  assert.deepEqual([mine.videoId, mine.title, mine.mine, mine.playing, mine.position, mine.theyAreHere], [ID, 'Big Buck Bunny', true, false, 0, false]);
  const theirs = await on(b, path);
  assert.deepEqual([theirs.videoId, theirs.mine, theirs.theyAreHere], [ID, false, true]);
  assert.deepEqual(data(await b.get(`${path}/us/waiting`).expect(200)).watch, { title: 'Big Buck Bunny', theyAreHere: true });
  assert.deepEqual(data(await b.get(`${path}/us`).expect(200)).watch, { canAdd: true, now: { title: 'Big Buck Bunny', theyAreHere: true } });

  await put(a, path, OTHER);
  await a.del(`${path}/watch`).expect(200);
  await put(a, path);
  const told = await prisma.tbl_notification.findMany({ where: { user_id: b.id, title: 'Watch something together' } });
  assert.equal(told.length, 1);
  assert.doesNotMatch(told[0].body, /Asha|Bunny/);
  assert.equal(await prisma.tbl_notification.count({ where: { user_id: a.id, title: 'Watch something together' } }), 0);
});

test('playing, pausing and moving count for both; each change has a new number', async () => {
  const { a, b, c, path } = await pair();
  const first = await put(a, path);
  const playing = await control(b, path, { playing: true, position: 12.5 });
  assert.ok(playing.rev > first.rev);
  await here(a, path, true);
  await age(c, 10);
  const seen = await on(a, path);
  assert.deepEqual([seen.playing, seen.position], [true, 12.5]);
  // The app works out the moment from these two, not from the phone's own clock.
  assert.ok(Math.abs(seen.now - seen.at - 10_000) < 2000);
  const paused = await control(a, path, { playing: false, position: 22.4 });
  assert.deepEqual([paused.playing, paused.position], [false, 22.4]);

  for (const bad of [{ playing: true }, { playing: true, position: -1 }, { playing: true, position: 1e9 }, { playing: 'yes', position: 1 }]) await a.post(`${path}/watch/control`, { videoId: ID, ...bad }).expect(400);
});

test('it can’t be made part of a plan: YouTube doesn’t allow charging people to watch', async () => {
  const { a, path } = await pair();
  // Also not by a plan that was given it before.
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: { ...freePlan.entitlements, watchTogether: false } } });
  await put(a, path);
  assert.equal(data(await a.get(`${path}/us`).expect(200)).watch.canAdd, true);
  assert.ok(!('watchTogether' in data(await a.get('/me/entitlements').expect(200)).features));
  const admin = await staff();
  const { plans, featureKeys } = data(await admin.get('/billing/plans').expect(200));
  assert.ok(featureKeys.includes('sharedPlaylist') && !featureKeys.includes('watchTogether'));
  assert.ok(plans.length);
  assert.equal(data(await admin.get('/extras/overview').expect(200)).items.find((r) => r.key === 'watchTogether').plans, null);
});

test('a change meant for the video before doesn’t touch the new one; after the end there is nothing to change', async () => {
  const { a, b, path } = await pair();
  await put(a, path);
  await control(a, path, { playing: true, position: 300 });
  await put(b, path, OTHER);
  const answer = await control(a, path, { playing: false, position: 301 });
  assert.deepEqual([answer.videoId, answer.position, answer.playing], [OTHER, 0, false]);
  await a.del(`${path}/watch`).expect(200);
  assert.equal(await on(b, path), null);
  assert.equal(code(await b.post(`${path}/watch/control`, { videoId: OTHER, playing: true, position: 0 }).expect(404)), 'WATCH_OVER');
  // Saying "I'm here" doesn't bring it back.
  assert.equal(data(await here(b, path, true)).state, null);
  assert.equal(await redis.exists(`watch:${path.split('/').at(-1)}`), 0);
});

test('it pauses where it was when both have left, also when an app just stopped', async () => {
  const { a, b, c, path } = await pair();
  await put(a, path);
  await here(b, path, true);
  await control(a, path, { playing: true, position: 100 });
  await age(c, 20);
  await here(b, path, true);
  await here(a, path, false);
  let seen = await on(b, path);
  assert.deepEqual([seen.playing, seen.theyAreHere], [true, false]);
  await here(b, path, false);
  seen = await on(a, path);
  assert.equal(seen.playing, false);
  assert.ok(Math.abs(seen.position - 120) < 2, `${seen.position}`);

  await control(a, path, { playing: true, position: 200 });
  await age(c, 600);
  seen = await on(b, path);
  assert.deepEqual([seen.playing, seen.position], [false, 200]);
  // Coming back doesn't set it running either.
  seen = data(await here(b, path, true)).state;
  assert.deepEqual([seen.playing, seen.position], [false, 200]);
  assert.equal((await on(b, path)).playing, false);
});

test('only for the two of an open match, and forgotten when it ends', async () => {
  const { a, b, c, path } = await pair();
  const stranger = await member();
  await put(a, path);
  for (const r of [await stranger.get(`${path}/watch`), await stranger.post(`${path}/watch`, { link: link() }), await stranger.post(`${path}/watch/control`, { videoId: ID, playing: true, position: 0 }), await stranger.post(`${path}/watch/here`, { here: true }), await stranger.del(`${path}/watch`)]) assert.equal(r.status, 404);
  await b.post(`/matches/${c.matchId}/unmatch`, {}).expect(200);
  assert.equal(await redis.exists(`watch:${c.conversationId}`), 0);
  await a.get(`${path}/watch`).expect(404);
});

test('switched off by staff: gone from the app, and nothing can be started or changed', async () => {
  const { a, path } = await pair();
  const admin = await staff();
  await put(a, path);
  const shown = async () => data(await http.get('/api/v1/config').expect(200)).features.watchTogether;
  assert.equal(await shown(), true);
  const rows = data(await admin.get('/extras/overview').expect(200));
  assert.ok((rows.features ?? rows.items).find((r) => r.key === 'watchTogether').usage.find((u) => u.label === 'Videos put on').value >= 1);
  await admin.put('/config/settings/pair.watch_enabled', { value: 0, reason: 'testing' }).expect(200);
  invalidateSettings();
  assert.equal(await shown(), false);
  assert.deepEqual(data(await a.get(`${path}/watch`).expect(200)), { available: false, state: null });
  assert.equal(data(await a.get(`${path}/us`).expect(200)).watch, null);
  assert.equal(code(await a.post(`${path}/watch`, { link: link() }).expect(403)), 'PAIR_OFF');
  assert.equal(code(await a.post(`${path}/watch/control`, { videoId: ID, playing: true, position: 0 }).expect(403)), 'PAIR_OFF');
});

test('what was refused leaves no trace, and what is kept expires', async () => {
  const { a, c, path } = await pair();
  youtube = { ok: false, status: 401 };
  assert.equal(code(await a.post(`${path}/watch`, { link: link() }).expect(409)), 'WATCH_NOT_ALLOWED');
  assert.equal(code(await a.post(`${path}/watch`, { link: 'https://vimeo.com/1' }).expect(400)), 'WATCH_LINK_UNKNOWN');
  assert.equal(await on(a, path), null);
  youtube = { ok: true, status: 200, json: async () => ({ title: 'x' }) };
  await put(a, path);
  const ttl = await redis.ttl(`watch:${c.conversationId}`);
  assert.ok(ttl > 0 && ttl <= 3 * 3600, `${ttl}`);
});
