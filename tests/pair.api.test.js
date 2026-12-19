import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { invalidateSettings } from '../src/common/settings.js';
import { handlers } from '../src/jobs/handlers.js';
import { collectPersonalData, completeDeletion } from '../src/modules/account/account.service.js';
import { planBenefits } from '../src/modules/billing/billing.service.js';
import { weekOf } from '../src/modules/pair/challenges.service.js';
import { GAMES } from '../src/modules/pair/gameQuestions.js';
import { lookUp, songLink } from '../src/modules/pair/songLinks.js';
import { clearLimits, http, match, member, prisma, redis, staff } from './setup/app.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const soon = (ms) => new Date(Date.now() + ms);
const KEYS = ['coupleCalendar', 'sharedMemories', 'pairGames', 'pairChallenges', 'sharedPlaylist'];
const SWITCHES = ['pair.calendar_enabled', 'pair.memories_enabled', 'pair.games_enabled', 'pair.challenges_enabled', 'pair.playlist_enabled'];
let freePlan;

const setting = async (key, value) => {
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value }, update: { value } });
  invalidateSettings();
};
const freeHas = (patch) => prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: { ...freePlan.entitlements, ...patch } } });

before(async () => {
  freePlan = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'free' } });
});
beforeEach(async () => {
  await clearLimits();
  const told = await redis.keys('pair:told:*');
  if (told.length) await redis.del(told);
  for (const k of SWITCHES) await setting(k, 1);
  await setting('pair.items_max', 200);
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: freePlan.entitlements } });
});

async function pair() {
  const [a, b] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' })];
  const c = await match(a, b);
  return { a, b, c, path: `/conversations/${c.conversationId}` };
}
const notices = (m, title) => prisma.tbl_notification.findMany({ where: { user_id: m.id, title } });
const data = (r) => r.body.data;

// ─────────────────────────────────────────────── Who can do what

test('free until staff say otherwise, and a switched-off part is gone', async () => {
  const silent = { ...freePlan.entitlements };
  for (const k of KEYS) delete silent[k];
  // A Free plan saved before these features existed says nothing about them.
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: silent } });
  for (const k of KEYS) {
    assert.equal(planBenefits({ plan_key: 'free', entitlements: silent })[k], true, k);
    assert.equal(planBenefits({ plan_key: 'gold', entitlements: silent })[k], false, k);
  }
  assert.equal(planBenefits({ plan_key: 'free', entitlements: { ...silent, pairGames: false } }).pairGames, false);
  const features = data(await http.get('/api/v1/config').expect(200)).features;
  for (const k of KEYS) assert.equal(features[k], true, k);

  const { a, b, path } = await pair();
  const event = { title: 'Chai at the lake', startsAt: soon(2 * DAY) };
  await a.post(`${path}/calendar`, event).expect(201);

  await setting('pair.calendar_enabled', 0);
  assert.equal(data(await http.get('/api/v1/config')).features.coupleCalendar, false);
  assert.equal((await a.post(`${path}/calendar`, event).expect(403)).body.error.code, 'PAIR_OFF');
  assert.equal(data(await b.get(`${path}/us`).expect(200)).calendar, null);
  await setting('pair.calendar_enabled', 1);

  // Moved to a paid plan: adding asks for an upgrade, looking and removing don't.
  await freeHas({ coupleCalendar: false, pairGames: false });
  const refused = (await b.post(`${path}/calendar`, event).expect(403)).body.error;
  assert.equal(refused.code, 'BILLING_UPGRADE_REQUIRED');
  assert.equal(refused.details.feature, 'coupleCalendar');
  const shown = data(await b.get(`${path}/us`).expect(200));
  assert.equal(shown.calendar.canAdd, false);
  assert.equal(shown.calendar.next.title, 'Chai at the lake');
  await b.del(`${path}/calendar/${shown.calendar.next.id}`).expect(200);
});

test('nobody else can see or add anything, and unmatching or blocking closes the page', async () => {
  const { a, b, c, path } = await pair();
  const stranger = await member();
  const event = data(await a.post(`${path}/calendar`, { title: 'Museum', startsAt: soon(DAY) }).expect(201));
  const game = data(await a.post(`${path}/games`, { game: 'this_or_that' }).expect(201)).game;
  const range = `from=${soon(0).toISOString()}&to=${soon(30 * DAY).toISOString()}`;
  for (const p of ['/us', '/us/waiting', `/calendar?${range}`, '/memories', '/songs', '/games', `/games/${game.gameId}`, '/challenges']) await stranger.get(path + p).expect(404);
  await stranger.post(`${path}/calendar`, { title: 'x', startsAt: soon(DAY) }).expect(404);
  await stranger.post(`${path}/games/${game.gameId}/answers`, { answers: {} }).expect(404);
  await stranger.del(`${path}/calendar/${event.id}`).expect(404);

  // Someone in another chat can't reach it by putting their own chat's number in front.
  const other = await match(stranger, await member());
  await stranger.put(`/conversations/${other.conversationId}/calendar/${event.id}`, { title: 'Mine', startsAt: soon(DAY) }).expect(404);
  await stranger.del(`/conversations/${other.conversationId}/games/${game.gameId}`).expect(404);

  await b.post(`/users/${a.id}/block`).expect(200);
  for (const m of [a, b]) {
    await m.get(`${path}/us`).expect(404);
    await m.get(`${path}/calendar?${range}`).expect(404);
    await m.post(`${path}/calendar`, { title: 'x', startsAt: soon(DAY) }).expect(404);
    assert.deepEqual(data(await m.get('/me/calendar').expect(200)).items, []);
  }
  assert.equal(await prisma.tbl_shared_event.count({ where: { conversation_id: c.conversationId } }), 1);
});

// ─────────────────────────────────────────────── Calendar

test('the calendar holds agreed dates and anything else, for both', async () => {
  const { a, b, c, path } = await pair();
  const day = soon(3 * DAY);
  const { message } = data(await a.post(`${path}/dates`, { activity: 'coffee', startsAt: day, place: 'Blue Tokai' }).expect(201));
  const added = data(await b.post(`${path}/calendar`, { title: '  Asha’s \n exam ', place: 'Don’t call before 5', startsAt: new Date(day.getTime() + HOUR) }).expect(201));
  assert.equal(added.title, 'Asha’s exam');
  assert.equal(added.mine, true);

  const month = `${path}/calendar?from=${soon(0).toISOString()}&to=${soon(31 * DAY).toISOString()}`;
  let items = data(await a.get(month).expect(200)).items;
  assert.deepEqual(items.map((i) => [i.kind, i.title, i.status, i.mine]), [['date', 'Coffee', 'proposed', true], ['event', 'Asha’s exam', 'planned', false]]);
  assert.equal(items[0].messageId, message.messageId);

  // "My dates" lists what is agreed, not what is only asked.
  assert.deepEqual(data(await a.get('/me/calendar')).items.map((i) => i.title), ['Asha’s exam']);
  await b.post(`${path}/dates/${message.date.planId}/respond`, { response: 'accept' }).expect(200);
  const mine = data(await a.get('/me/calendar')).items;
  assert.deepEqual(mine.map((i) => [i.title, i.user.displayName, i.conversationId]), [['Coffee', 'Ravi', String(c.conversationId)], ['Asha’s exam', 'Ravi', String(c.conversationId)]]);
  assert.equal(data(await b.get(`${path}/us`)).calendar.next.title, 'Coffee');

  // Only the member who added it changes it; either can take it out.
  const edit = { title: 'Asha’s last exam', startsAt: added.startsAt };
  assert.equal((await a.put(`${path}/calendar/${added.id}`, edit).expect(403)).body.error.code, 'EVENT_NOT_YOURS');
  assert.equal(data(await b.put(`${path}/calendar/${added.id}`, edit).expect(200)).place, null);
  await a.del(`${path}/calendar/${added.id}`).expect(200);
  await a.del(`${path}/calendar/${added.id}`).expect(404);

  items = data(await b.get(month)).items;
  assert.deepEqual(items.map((i) => [i.title, i.status]), [['Coffee', 'accepted']]);
  // A date message one member removed from their own view leaves their calendar too.
  await b.del(`${path}/messages/${message.messageId}?for=me`).expect(200);
  assert.deepEqual(data(await b.get(month)).items, []);
  assert.equal(data(await a.get(month)).items.length, 1);

  assert.equal((await notices(a, 'New in your calendar')).length, 1);
  const stored = await prisma.$queryRaw`SELECT details_enc FROM tbl_shared_event`;
  assert.ok(!JSON.stringify(stored).includes('exam'));
});

test('times, sizes and amounts are checked', async () => {
  const { a, path } = await pair();
  const add = (body) => a.post(`${path}/calendar`, body);
  assert.equal((await add({ title: 'Yesterday', startsAt: soon(-HOUR) }).expect(400)).body.error.code, 'EVENT_IN_PAST');
  assert.equal((await add({ title: 'Far', startsAt: soon(400 * DAY) }).expect(400)).body.error.code, 'EVENT_TOO_FAR');
  await add({ title: ' ', startsAt: soon(DAY) }).expect(400);
  await add({ title: 'x'.repeat(81), startsAt: soon(DAY) }).expect(400);
  await add({ title: 'ok', startsAt: soon(DAY), note: 'no such field' }).expect(400);
  await a.get(`${path}/calendar?from=${soon(0).toISOString()}&to=${soon(101 * DAY).toISOString()}`).expect(400);
  await a.get(`${path}/calendar?from=${soon(DAY).toISOString()}&to=${soon(0).toISOString()}`).expect(400);

  await setting('pair.items_max', 10);
  for (let i = 0; i < 10; i++) await add({ title: `Plan ${i}`, startsAt: soon(DAY + i * HOUR) }).expect(201);
  assert.equal((await add({ title: 'One more', startsAt: soon(DAY) }).expect(409)).body.error.code, 'PAIR_FULL');
});

test('both are reminded once, an hour before, unless they muted the chat', async () => {
  const { a, b, c, path } = await pair();
  const { id } = data(await a.post(`${path}/calendar`, { title: 'Film', startsAt: soon(2 * HOUR) }).expect(201));
  const title = 'Coming up soon';
  await handlers['dates.sweep']({});
  assert.equal((await notices(a, title)).length, 0);
  // Two hours later it is 45 minutes away.
  await prisma.tbl_shared_event.update({ where: { event_id: BigInt(id) }, data: { starts_at: soon(45 * MINUTE), created_date: soon(-DAY) } });
  await b.put(`${path}/mute`, { muted: true }).expect(200);
  await handlers['dates.sweep']({});
  await handlers['dates.sweep']({});
  const [notice, ...more] = await notices(a, title);
  assert.equal(more.length, 0);
  assert.equal(notice.deep_link, `zuneio://us/${c.conversationId}`);
  assert.ok(!`${notice.title} ${notice.body}`.includes('Film'));
  assert.equal((await notices(b, title)).length, 0);

  // Moved to another day: reminded again then.
  await a.put(`${path}/calendar/${id}`, { title: 'Film', startsAt: soon(3 * DAY) }).expect(200);
  assert.equal((await prisma.tbl_shared_event.findUnique({ where: { event_id: BigInt(id) } })).reminder_sent_at, null);
});

// ─────────────────────────────────────────────── Memories

test('a memory shows the message while it is in the chat, and goes when that goes', async () => {
  const { a, b, c, path } = await pair();
  const hello = await c.say(a, 'You make terrible jokes and I love it');
  const save = (who, messageId, caption) => who.post(`${path}/memories`, { messageId: String(messageId), caption });
  const first = data(await save(b, hello.message_id, 'The first one').expect(201));
  assert.equal(first.duplicate, false);
  assert.equal(first.memory.message.body, 'You make terrible jokes and I love it');
  // Saving it again, from the other side, is the same memory.
  const again = data(await save(a, hello.message_id, 'Mine').expect(200));
  assert.equal(again.memory.memoryId, first.memory.memoryId);
  assert.equal(again.memory.caption, 'The first one');
  assert.equal(again.memory.mine, false);

  const second = await c.say(b, 'See you on Friday');
  await save(a, second.message_id).expect(201);
  const page = data(await a.get(`${path}/memories?limit=1`).expect(200));
  assert.deepEqual(page.items.map((m) => m.message.body), ['See you on Friday']);
  const rest = data(await a.get(`${path}/memories?limit=1&cursor=${page.nextCursor}`).expect(200));
  assert.deepEqual([rest.items.length, rest.nextCursor], [1, null]);
  assert.equal(data(await a.get(`${path}/us`)).memories.count, 2);

  // Unsent: gone for both. Deleted for me: gone for me only.
  await a.del(`${path}/messages/${hello.message_id}?for=everyone`).expect(200);
  await a.del(`${path}/messages/${second.message_id}?for=me`).expect(200);
  assert.equal(data(await a.get(`${path}/memories`)).items.length, 0);
  assert.deepEqual(data(await b.get(`${path}/memories`)).items.map((m) => m.message.body), ['See you on Friday']);
  await save(b, hello.message_id).expect(404);

  // From another chat, or a call: no.
  const elsewhere = await match(a, await member());
  const there = await elsewhere.say(a, 'Other chat');
  await save(a, there.message_id).expect(404);
  const call = await prisma.tbl_call.create({ data: { conversation_id: c.conversationId, caller_user_id: a.id, callee_user_id: b.id, media: 'audio', status: 'ended', caller_session_id: 1n } });
  const entry = await c.say(a, '', { call_id: call.call_id });
  assert.equal((await save(a, entry.message_id).expect(400)).body.error.code, 'MEMORY_NOT_A_MESSAGE');

  const [left] = data(await b.get(`${path}/memories`)).items;
  await b.del(`${path}/memories/${left.memoryId}`).expect(200);
  assert.equal((await b.get(`${path}/messages`)).body.data.items.some((m) => m.body === 'See you on Friday'), true);
});

// ─────────────────────────────────────────────── Playlist

test('only songs from known music sites, without the tracking parts', () => {
  const good = [
    ['https://open.spotify.com/track/3n3Ppam7vgaVa1iaRUc9Lp?si=abc123&utm_source=copy', 'https://open.spotify.com/track/3n3Ppam7vgaVa1iaRUc9Lp', 'spotify'],
    ['https://open.spotify.com/intl-de/track/3n3Ppam7vgaVa1iaRUc9Lp', 'https://open.spotify.com/intl-de/track/3n3Ppam7vgaVa1iaRUc9Lp', 'spotify'],
    ['https://youtu.be/dQw4w9WgXcQ?si=zzz', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'youtube'],
    ['http://m.youtube.com/watch?v=dQw4w9WgXcQ&t=30s&list=RD', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'youtube'],
    ['https://music.youtube.com/watch?v=dQw4w9WgXcQ', 'https://music.youtube.com/watch?v=dQw4w9WgXcQ', 'youtube'],
    [' https://music.apple.com/in/album/song-name/1440841241?i=1440841251&ls=1 ', 'https://music.apple.com/in/album/song-name/1440841241?i=1440841251', 'apple'],
    ['https://www.jiosaavn.com/song/kesariya/OQkEeDpYfQY', 'https://www.jiosaavn.com/song/kesariya/OQkEeDpYfQY', 'jiosaavn'],
    ['https://gaana.com/song/kesariya-2', 'https://gaana.com/song/kesariya-2', 'gaana'],
    ['https://on.soundcloud.com/AbCd123', 'https://on.soundcloud.com/AbCd123', 'soundcloud'],
  ];
  for (const [raw, url, site] of good) assert.deepEqual(songLink(raw), { site, url });
  const bad = [
    'not a link',
    'https://example.com/track/1',
    'https://open.spotify.com.evil.example/track/3n3Ppam7vgaVa1iaRUc9Lp',
    'https://user:pass@open.spotify.com/track/3n3Ppam7vgaVa1iaRUc9Lp',
    'https://open.spotify.com:8080/track/3n3Ppam7vgaVa1iaRUc9Lp',
    'https://open.spotify.com/user/somebody',
    'https://www.youtube.com/redirect?q=https://evil.example',
    'https://www.youtube.com/@somechannel',
    'javascript:alert(1)',
    'https://soundcloud.com/someone',
  ];
  for (const raw of bad) assert.throws(() => songLink(raw), (e) => e.code === 'SONG_LINK_UNKNOWN', raw);
});

test('a song’s name is looked up without saying who asks, and does without', async () => {
  const asked = [];
  const answer = (body, ok = true) => async (url, options) => {
    asked.push([url, options]);
    return { ok, json: async () => body };
  };
  const url = songLink('https://music.youtube.com/watch?v=dQw4w9WgXcQ').url;
  assert.deepEqual(await lookUp(url, answer({ title: 'Kesariya', author_name: 'Arijit Singh - Topic' })), { title: 'Kesariya', artist: 'Arijit Singh' });
  assert.equal(new URL(asked[0][0]).hostname, 'www.youtube.com');
  assert.equal(asked[0][1].headers, undefined);
  const nothing = { title: null, artist: null };
  assert.deepEqual(await lookUp(url, answer({}, false)), nothing);
  assert.deepEqual(await lookUp(url, answer({ title: { x: 1 } })), nothing);
  assert.deepEqual(await lookUp(url, async () => { throw new Error('timed out'); }), nothing);
  assert.deepEqual(await lookUp('https://music.apple.com/in/song/x/1', () => assert.fail('no lookup there')), nothing);
});

test('two matches build a playlist', async () => {
  const { a, b, path } = await pair();
  const link = 'https://music.apple.com/in/song/kesariya/1633395671?ls=1';
  assert.deepEqual(data(await a.post(`${path}/songs/find`, { link }).expect(200)), { url: 'https://music.apple.com/in/song/kesariya/1633395671', site: 'Apple Music', title: null, artist: null });
  assert.equal((await a.post(`${path}/songs/find`, { link: 'https://example.com/x' }).expect(400)).body.error.code, 'SONG_LINK_UNKNOWN');

  const first = data(await a.post(`${path}/songs`, { title: 'Kesariya', artist: 'Arijit Singh', link }).expect(201));
  assert.equal(first.site, 'Apple Music');
  assert.equal((await b.post(`${path}/songs`, { title: 'Same one', link }).expect(409)).body.error.code, 'SONG_ALREADY_ADDED');
  await b.post(`${path}/songs`, { title: 'Iktara', artist: '' }).expect(201);
  assert.equal((await a.post(`${path}/songs`, { title: 'iktara' }).expect(409)).body.error.code, 'SONG_ALREADY_ADDED');
  await a.post(`${path}/songs`, { title: 'x', link: 'https://example.com' }).expect(400);

  const list = data(await b.get(`${path}/songs`).expect(200)).items;
  assert.deepEqual(list.map((s) => [s.title, s.artist, s.url && s.site, s.mine]), [['Iktara', null, null, true], ['Kesariya', 'Arijit Singh', 'Apple Music', false]]);
  const page = data(await b.get(`${path}/us`)).playlist;
  assert.deepEqual([page.count, page.latest.title], [2, 'Iktara']);
  await b.del(`${path}/songs/${first.songId}`).expect(200);
  assert.equal(data(await a.get(`${path}/songs`)).items.length, 1);
  // Songs added one after another send one notice.
  assert.equal((await notices(a, 'A new song for you both')).length, 1);
});

// ─────────────────────────────────────────────── Games

const all = (game, n) => Object.fromEntries(game.questions.map((q) => [q.key, n]));

test('answers stay hidden until both have answered', async () => {
  const { a, b, c, path } = await pair();
  const { game } = data(await a.post(`${path}/games`, { game: 'this_or_that' }).expect(201));
  assert.equal(game.questions.length, GAMES.this_or_that.count);
  assert.equal(game.state, 'your_turn');
  // Both pressing Start get the same one.
  assert.equal(data(await b.post(`${path}/games`, { game: 'this_or_that' }).expect(200)).game.gameId, game.gameId);
  assert.deepEqual(data(await b.get(`${path}/us/waiting`)).games.map((g) => [g.gameId, g.startedByMe]), [[game.gameId, false]]);

  const answers = `${path}/games/${game.gameId}/answers`;
  const missing = all(game, 0);
  delete missing[game.questions[0].key];
  await a.post(answers, { answers: missing }).expect(400);
  await a.post(answers, { answers: all(game, 2) }).expect(400);
  const after = data(await a.post(answers, { answers: all(game, 0) }).expect(200));
  assert.equal(after.state, 'waiting');
  assert.equal((await a.post(answers, { answers: all(game, 1) }).expect(409)).body.error.code, 'GAME_ANSWERED');

  const theirs = data(await b.get(`${path}/games/${game.gameId}`));
  assert.equal(theirs.state, 'your_turn');
  assert.ok(theirs.questions.every((q) => q.theirs === null && q.mine === null));
  assert.equal((await notices(b, 'Your turn')).length, 1);

  const picks = { ...all(game, 0), [game.questions[0].key]: 1 };
  const done = data(await b.post(answers, { answers: picks }).expect(200));
  assert.deepEqual([done.state, done.result], ['finished', { same: 6, of: 7 }]);
  assert.deepEqual([done.questions[0].mine, done.questions[0].theirs], [1, 0]);
  const [notice] = await notices(a, 'Your results are in');
  assert.equal(notice.deep_link, `zuneio://us/${c.conversationId}`);
  assert.deepEqual(data(await a.get(`${path}/us/waiting`)).games, []);
  assert.equal((await a.del(`${path}/games/${game.gameId}`).expect(409)).body.error.code, 'GAME_FINISHED');

  // The next one asks other things.
  const next = data(await b.post(`${path}/games`, { game: 'this_or_that' }).expect(201)).game;
  const before = new Set(game.questions.map((q) => q.key));
  assert.ok(next.questions.every((q) => !before.has(q.key)));
  await a.del(`${path}/games/${next.gameId}`).expect(200);
  assert.equal(data(await a.get(`${path}/games`)).finished.length, 1);
});

test('two answers at the same moment finish the game once', async () => {
  const { a, b, path } = await pair();
  const { game } = data(await a.post(`${path}/games`, { game: 'know_me' }).expect(201));
  const url = `${path}/games/${game.gameId}/answers`;
  await a.post(url, { answers: all(game, 0) }).expect(400);
  await Promise.all([
    a.post(url, { answers: all(game, 0), guesses: all(game, 1) }).expect(200),
    b.post(url, { answers: all(game, 1), guesses: all(game, 2) }).expect(200),
  ]);
  const seen = data(await a.get(`${path}/games/${game.gameId}`));
  assert.equal(seen.state, 'finished');
  assert.deepEqual(seen.result, { iKnew: 5, theyKnew: 0, of: 5 });
  assert.equal((await notices(a, 'Your results are in')).length + (await notices(b, 'Your results are in')).length, 1);
});

test('every question can be asked: keys are unique and have two to four options', () => {
  for (const [name, g] of Object.entries(GAMES)) {
    assert.equal(new Set(g.questions.map((q) => q.key)).size, g.questions.length, name);
    assert.ok(g.questions.length >= g.count * 3, name);
    for (const q of g.questions) assert.ok(q.options.length >= 2 && q.options.length <= 4 && new Set(q.options).size === q.options.length, q.key);
  }
});

// ─────────────────────────────────────────────── Challenges

test('a week starts on Monday in India', () => {
  // Sunday 18 January 2026, 23:59 in India, and a minute later.
  assert.equal(weekOf(new Date('2026-01-18T18:29:00Z')).start.toISOString().slice(0, 10), '2026-01-12');
  const w = weekOf(new Date('2026-01-18T18:30:00Z'));
  assert.equal(w.start.toISOString().slice(0, 10), '2026-01-19');
  assert.equal(w.from.toISOString(), '2026-01-18T18:30:00.000Z');
  assert.equal(w.to.toISOString(), '2026-01-25T18:30:00.000Z');
});

test('challenges are counted from what both did', async () => {
  const { a, b, c, path } = await pair();
  assert.deepEqual([data(await a.get(`${path}/challenges`)).started, data(await a.get(`${path}/challenges`)).items], [false, []]);
  const started = data(await a.post(`${path}/challenges`).expect(201));
  assert.equal(started.items.length, 3);
  // Starting again, from either side, changes nothing.
  assert.deepEqual(data(await b.post(`${path}/challenges`).expect(201)).items.map((i) => i.key), started.items.map((i) => i.key));
  assert.equal((await notices(b, 'This week, together')).length, 1);

  // The choice is the server's, so set the ones to check.
  const week = weekOf();
  const set = async (...keys) => {
    await prisma.tbl_pair_challenge.deleteMany({ where: { conversation_id: c.conversationId } });
    await prisma.tbl_pair_challenge.createMany({ data: keys.map((challenge_key) => ({ conversation_id: c.conversationId, week_start: week.start, challenge_key })) });
  };
  const items = async (who) => Object.fromEntries(data(await who.get(`${path}/challenges`).expect(200)).items.map((i) => [i.key, i]));
  const at = (day) => ({ created_date: new Date(week.from.getTime() + day * DAY + HOUR) });

  await set('talk_days', 'voice_each', 'song_each');
  await c.say(a, 'Hi', at(0));
  await c.say(b, 'Hello', at(0));
  await c.say(a, 'Only me', at(1));
  await c.say(a, '', { ...at(1), kind: 'voice' });
  let now = await items(a);
  assert.deepEqual([now.talk_days.count, now.talk_days.target, now.talk_days.done], [1, 3, false]);
  assert.deepEqual([now.voice_each.mine, now.voice_each.theirs, now.voice_each.done], [true, false, false]);
  assert.equal((await items(b)).voice_each.mine, false);

  // Many messages on one day are still one day.
  for (let i = 0; i < 20; i++) await c.say(i % 2 ? a : b, `${i}`, at(0));
  assert.equal((await items(a)).talk_days.count, 1);

  const voice = await c.say(b, '', { ...at(2), kind: 'voice' });
  await a.post(`${path}/songs`, { title: 'Iktara' }).expect(201);
  await b.post(`${path}/songs`, { title: 'Kabira' }).expect(201);
  now = await items(a);
  assert.ok(now.voice_each.done && now.song_each.done);
  // Done stays done.
  await prisma.tbl_message.update({ where: { message_id: voice.message_id }, data: { unsent_at: new Date() } });
  assert.ok((await items(b)).voice_each.done);
  const page = data(await b.get(`${path}/us`)).challenges;
  assert.deepEqual([page.started, page.completed, page.items.filter((i) => i.done).length], [true, 2, 2]);

  // Last week's, finished but never looked at, is still counted.
  await set();
  const last = new Date(week.start.getTime() - 7 * DAY);
  await prisma.tbl_pair_challenge.create({ data: { conversation_id: c.conversationId, week_start: last, challenge_key: 'photo_each' } });
  for (const who of [a, b]) await c.say(who, '', { created_date: new Date(week.from.getTime() - 2 * DAY), kind: 'photo' });
  const after = data(await a.get(`${path}/challenges`));
  assert.deepEqual([after.started, after.completed], [false, 1]);
});

test('nobody is set something their plan or the switches rule out', async () => {
  await freeHas({ voiceMessages: false, chatPhotos: false, sharedPlaylist: false, voiceCalls: false });
  await setting('pair.games_enabled', 0);
  await setting('pair.memories_enabled', 0);
  const { a, path } = await pair();
  assert.deepEqual(data(await a.post(`${path}/challenges`).expect(201)).items.map((i) => i.key).sort(), ['date', 'talk_days']);
});

// ─────────────────────────────────────────────── Safety, the member's data, and staff

test('what a match writes is checked, can be hidden, and can be reported', async () => {
  const { a, b, path } = await pair();
  await a.put('/safety/message-filter', { offensive: false, money: true, contact: false, words: [] }).expect(200);
  const event = data(await b.post(`${path}/calendar`, { title: 'Send money to my UPI', startsAt: soon(DAY) }).expect(201));
  assert.deepEqual([event.warning, event.filtered], [null, null]);
  const { next } = data(await a.get(`${path}/us`)).calendar;
  assert.match(next.warning, /never send money/);
  assert.equal(next.filtered, 'money');

  const reason = (await prisma.tbl_report_reason_master.findFirst({ where: { is_activated: true } })).reason_code;
  const report = { reportedUserId: String(b.id), contentType: 'shared', reasonCode: reason };
  await a.post('/reports', { ...report, contentRef: 'event:999999' }).expect(404);
  await a.post('/reports', { ...report, contentRef: 'profile:1' }).expect(400);
  // Not somebody else's, and not your own.
  await (await member()).post('/reports', { ...report, contentRef: `event:${event.id}` }).expect(404);
  await a.post('/reports', { ...report, contentRef: `event:${event.id}` }).expect(201);
  // It can still be seen by a moderator after it is removed.
  await b.del(`${path}/calendar/${event.id}`).expect(200);
  const admin = await staff();
  const kase = await prisma.tbl_moderation_case.findFirst({ where: { subject_user_id: b.id } });
  const seen = data(await admin.get(`/moderation/cases/${kase.case_id}`).expect(200)).reports[0];
  assert.equal(seen.contentType, 'shared');
  assert.equal(seen.evidence[0].text, '[Shared calendar] Send money to my UPI');
});

test('what a member added is in their copy, and goes with their account', async () => {
  const { a, b, c, path } = await pair();
  await a.post(`${path}/calendar`, { title: 'Picnic', startsAt: soon(DAY) }).expect(201);
  await b.post(`${path}/calendar`, { title: 'Ravi’s plan', startsAt: soon(DAY) }).expect(201);
  await a.post(`${path}/songs`, { title: 'Iktara' }).expect(201);
  const msg = await c.say(b, 'Hello');
  await a.post(`${path}/memories`, { messageId: String(msg.message_id), caption: 'The start' }).expect(201);
  const { game } = data(await a.post(`${path}/games`, { game: 'this_or_that' }).expect(201));
  await b.post(`${path}/games/${game.gameId}/answers`, { answers: all(game, 1) }).expect(200);
  await a.post(`${path}/games/${game.gameId}/answers`, { answers: all(game, 0) }).expect(200);
  await a.post(`${path}/challenges`).expect(201);

  const copy = (await collectPersonalData(a.id)).sharedWithMatches;
  assert.deepEqual([copy.calendar.map((e) => e.title), copy.songs[0].title, copy.memories[0].caption], [['Picnic'], 'Iktara', 'The start']);
  assert.ok(Object.values(copy.gameAnswers[0].answers).every((n) => n === 0));

  const request = await prisma.tbl_user_deletion_request.create({ data: { user_id: a.id, previous_status: 'active', due_at: soon(-MINUTE) } });
  await completeDeletion(request.request_id);
  const here = { where: { conversation_id: c.conversationId } };
  assert.equal(await prisma.tbl_shared_event.count(here), 1);
  for (const t of ['tbl_shared_song', 'tbl_shared_memory', 'tbl_pair_game', 'tbl_pair_challenge']) assert.equal(await prisma[t].count(here), 0, t);
});

test('staff see totals, choose who can add, and nothing anyone wrote', async () => {
  const { a, path } = await pair();
  await a.post(`${path}/songs`, { title: 'Secret song title' }).expect(201);
  const admin = await staff();
  const res = await admin.get('/extras/overview').expect(200);
  assert.ok(!JSON.stringify(res.body).includes('Secret'));
  const rows = data(res).items.filter((i) => KEYS.includes(i.key));
  assert.equal(rows.length, 5);
  for (const r of rows) assert.ok(r.ready && r.enabled && ['Free', 'Premium', 'Gold'].every((p) => r.plans.includes(p)), r.key);
  assert.ok(rows.find((r) => r.key === 'sharedPlaylist').usage.find((u) => u.label === 'Songs added').value >= 1);

  // Saving something else on the Free plan doesn't quietly switch these off.
  const silent = { ...freePlan.entitlements };
  for (const k of KEYS) delete silent[k];
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: silent } });
  const { plans } = data(await admin.get('/billing/plans').expect(200));
  const free = plans.find((p) => p.isFree);
  assert.equal(free.benefits.pairGames, true);
});
