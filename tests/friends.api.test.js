import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { handlers } from '../src/jobs/handlers.js';
import { invalidateSettings } from '../src/common/settings.js';
import { collectPersonalData } from '../src/modules/account/account.service.js';
import { decideMystery, mysteryDay, mysteryFor } from '../src/modules/discovery/mystery.service.js';
import { cleanVouch, vouchesOf, writeVouch } from '../src/modules/vouches/vouches.service.js';
import { clearLimits, http, match, member, prisma, staff } from './setup/app.js';

const DAY = 86_400_000;
const data = (res) => res.body.data;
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

/** Only these members can meet each other: an age nobody else in the test data has. */
let age = 60;
const circle = async (...people) => {
  age += 1;
  // Also not those an earlier run left in the test database.
  const born = new Date(Date.UTC(new Date().getUTCFullYear() - age, 0, 1));
  await prisma.tbl_user_master.updateMany({ where: { profile: { date_of_birth: born } }, data: { discovery_eligible: false } });
  const out = [];
  for (const p of people) {
    const m = await member({ years: age, ...p });
    await prisma.tbl_user_preference.update({ where: { user_id: m.id }, data: { age_min: age, age_max: age } });
    out.push(m);
  }
  return out;
};

// ─────────────────────────────────────────────── Words from friends

const GOOD = { name: 'Meera', relation: 'best_friend', qualities: ['Kind', 'Funny'], text: 'The first person I call with good news, and the last to leave a party.', sure: 'yes' };
const pathOf = (url) => new URL(url).pathname;
const page = (path) => http.get(path).set('Accept', 'text/html');
const send = (path, body) => http.post(path).type('form').send(body);

test('a friend writes through a link, and it shows only once the member agrees', async () => {
  const [a, b] = await circle({ name: 'Asha' }, { name: 'Ravi' });
  const made = data(await a.post('/me/vouches').expect(201));
  assert.match(made.url, /\/vouch\/[\w-]{40,}$/);
  const path = pathOf(made.url);

  let html = (await page(path).expect(200)).text;
  assert.match(html, /What makes Asha great\?/);
  assert.doesNotMatch(html, /<script/);
  // Nothing about the member but their name.
  assert.ok(!html.includes(String(a.id)) && !html.includes(a.email));
  html = (await send(path, { do: 'send', ...GOOD }).expect(200)).text;
  assert.match(html, /Asha will read it/);

  const profile = async () => data(await b.get(`/users/${a.id}/profile`).expect(200)).vouches;
  assert.deepEqual(await profile(), []);
  const mine = data(await a.get('/me/vouches').expect(200));
  assert.deepEqual([mine.items.length, mine.items[0].status, mine.items[0].relation, mine.items[0].qualities], [1, 'waiting', 'Best friend', ['Kind', 'Funny']]);
  assert.ok(!('url' in mine.items[0]) && !JSON.stringify(mine).includes(path.split('/').pop()), 'the key is shown only once');
  const notice = await prisma.tbl_notification.findFirst({ where: { user_id: a.id }, orderBy: { notification_id: 'desc' } });
  assert.deepEqual([notice.title, notice.deep_link], ['A friend wrote about you', 'zuneio://vouches']);

  await b.patch(`/me/vouches/${mine.items[0].id}`, { shown: true }).expect(404);
  assert.equal(data(await a.patch(`/me/vouches/${mine.items[0].id}`, { shown: true }).expect(200)).status, 'shown');
  assert.deepEqual(await profile(), [{ name: 'Meera', relation: 'Best friend', qualities: ['Kind', 'Funny'], text: GOOD.text }]);
  assert.equal(data(await a.get('/me/preview').expect(200)).vouches.length, 1);
  assert.equal(data(await b.get('/discovery').expect(200)).items.find((p) => p.userId === String(a.id)).vouches.length, 1);
  assert.match((await page(path)).text, /It’s on Asha’s profile/);

  // A second answer changes nothing; the friend can take it back at any time.
  await send(path, { do: 'send', ...GOOD, text: 'Something else entirely, written later.' }).expect(200);
  assert.equal((await profile())[0].text, GOOD.text);
  assert.match((await send(path, { do: 'remove' }).expect(200)).text, /It’s gone/);
  assert.deepEqual(await profile(), []);
  await page(path).expect(404);
});

test('what a friend writes is checked, and what they typed is not lost', async () => {
  const bad = [
    [{ ...GOOD, name: ' 123 ' }, 'VOUCH_NAME'],
    [{ ...GOOD, relation: 'constructor' }, 'VOUCH_RELATION'],
    [{ ...GOOD, qualities: ['Kind', 'Funny', 'Loyal', 'Calm'] }, 'VOUCH_QUALITIES'],
    [{ ...GOOD, qualities: 'Rich' }, 'VOUCH_QUALITIES'],
    [{ ...GOOD, text: 'Nice' }, 'VOUCH_SHORT'],
    [{ ...GOOD, text: 'a'.repeat(301) }, 'VOUCH_LONG'],
    [{ ...GOOD, text: 'She is a total bitch, honestly' }, 'VOUCH_WORDS'],
    [{ ...GOOD, text: 'Call her on 98765 43210 and see for yourself' }, 'VOUCH_CONTACT'],
    [{ ...GOOD, text: 'Follow me on instagram for more of this' }, 'VOUCH_CONTACT'],
    [{ ...GOOD, text: 'More about her at www.example.com today' }, 'VOUCH_CONTACT'],
    [{ ...GOOD, sure: undefined }, 'VOUCH_SURE'],
  ];
  for (const [input, code] of bad) assert.throws(() => cleanVouch(input, 300), { code }, code);
  // A single tick arrives as text, and names lose anything that isn't one.
  const one = cleanVouch({ ...GOOD, qualities: 'Loyal', name: 'Meera <b>', text: ' Line one \r\n\r\n\r\n line two ' }, 300);
  assert.deepEqual([one.qualities, one.friend_name, one.body], [['Loyal'], 'Meera b', 'Line one\nline two']);

  const a = await member({ name: 'Asha' });
  const path = pathOf(data(await a.post('/me/vouches').expect(201)).url);
  const html = (await send(path, { do: 'send', ...GOOD, text: '<img src=x onerror=alert(1)> call 9876543210' }).expect(400)).text;
  assert.match(html, /leave out links, phone numbers/);
  assert.ok(!html.includes('<img') && html.includes('value="Meera"') && html.includes('value="best_friend" selected'));
  assert.equal(await prisma.tbl_friend_vouch.count({ where: { user_id: a.id, status: 'invited' } }), 1);
});

test('links: how many, how long, cancelling, and who is gone', async () => {
  const a = await member({ name: 'Asha' });
  const made = [];
  for (let i = 0; i < 5; i++) made.push(data(await a.post('/me/vouches').expect(201)));
  assert.equal((await a.post('/me/vouches').expect(409)).body.error.code, 'VOUCH_WAITING');
  assert.equal(data(await a.get('/me/vouches')).canAsk, false);
  await a.del(`/me/vouches/${made[0].id}`).expect(200);
  await page(pathOf(made[0].url)).expect(404);

  const late = pathOf(made[1].url);
  await prisma.tbl_friend_vouch.update({ where: { vouch_id: BigInt(made[1].id) }, data: { expires_at: new Date(Date.now() - 1000) } });
  await page(late).expect(404);
  await send(late, { do: 'send', ...GOOD }).expect(404);
  assert.equal(data(await a.get('/me/vouches')).items.length, 3);
  await handlers['visits.sweep']();
  assert.equal(await prisma.tbl_friend_vouch.count({ where: { vouch_id: BigInt(made[1].id) } }), 0);

  // Two answers at once: one is kept.
  const key = pathOf(made[2].url).split('/').pop();
  await Promise.all([writeVouch(key, GOOD), writeVouch(key, { ...GOOD, name: 'Someone' })]);
  assert.equal(await prisma.tbl_notification.count({ where: { user_id: a.id, deep_link: 'zuneio://vouches' } }), 1);

  await prisma.tbl_user_master.update({ where: { user_id: a.id }, data: { is_deleted: true } });
  await page(pathOf(made[3].url)).expect(404);
  await page(pathOf(made[2].url)).expect(404);
});

test('a profile shows only so many, the switch hides them all, and they are in the member’s data', async () => {
  const [a, b] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' })];
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const made = data(await a.post('/me/vouches').expect(201));
    await writeVouch(pathOf(made.url).split('/').pop(), { ...GOOD, name: `Friend${'abcd'[i]}` });
    ids.push(made.id);
  }
  for (const id of ids.slice(0, 3)) await a.patch(`/me/vouches/${id}`, { shown: true }).expect(200);
  assert.equal((await a.patch(`/me/vouches/${ids[3]}`, { shown: true }).expect(409)).body.error.code, 'VOUCH_SHOWN_MAX');
  await a.patch(`/me/vouches/${ids[0]}`, { shown: false }).expect(200);
  await a.patch(`/me/vouches/${ids[3]}`, { shown: true }).expect(200);
  const seen = async () => data(await b.get(`/users/${a.id}/profile`).expect(200)).vouches;
  assert.equal((await seen()).length, 3);

  await settings({ 'vouches.enabled': 0 }, async () => {
    assert.deepEqual(await seen(), []);
    assert.equal((await a.post('/me/vouches').expect(403)).body.error.code, 'VOUCHES_OFF');
    // Reading, hiding and deleting still work.
    await a.patch(`/me/vouches/${ids[3]}`, { shown: false }).expect(200);
    assert.equal(data(await a.get('/me/vouches').expect(200)).available, false);
  });
  const copy = await collectPersonalData(a.id);
  assert.equal(copy.wordsFromFriends.length, 4);
  assert.ok(copy.wordsFromFriends[0].text);
});

test('staff can take one off the profile, and an appeal brings it back for the member to decide', async () => {
  const a = await member({ name: 'Asha' });
  const admin = await staff();
  const made = data(await a.post('/me/vouches').expect(201));
  await writeVouch(pathOf(made.url).split('/').pop(), GOOD);
  await a.patch(`/me/vouches/${made.id}`, { shown: true }).expect(200);
  assert.equal(data(await admin.get(`/users/${a.id}`).expect(200)).vouches[0].id, made.id);
  const reason = (await prisma.tbl_report_reason_master.findFirst({ where: { is_activated: true } })).reason_code;
  const action = data(await admin.post(`/users/${a.id}/enforcement`, { actionType: 'content_removal', reasonCode: reason, vouchIds: [made.id] }).expect(201));
  // Asked directly: a test member has no photo, so an action like this takes them out of Discover.
  assert.deepEqual((await vouchesOf([a.id])).get(a.id) ?? [], []);
  assert.equal((await a.patch(`/me/vouches/${made.id}`, { shown: true }).expect(409)).body.error.code, 'VOUCH_REMOVED');
  assert.equal(data(await a.get('/me/vouches')).items[0].status, 'removed');

  await a.post('/moderation/appeals', { actionId: action.actionId, statement: 'My friend wrote this about me and it is kind.' }).expect(201);
  const appeal = await prisma.tbl_moderation_appeal.findFirst({ where: { action_id: BigInt(action.actionId) } });
  const other = await staff();
  await other.post(`/appeals/${appeal.appeal_id}/decision`, { decision: 'overturn', notes: 'It is fine after all.' }).expect(200);
  assert.equal(data(await a.get('/me/vouches')).items[0].status, 'hidden');
});

// ─────────────────────────────────────────────── Mystery Match

const today = (m) => m.get('/discovery/mystery').expect(200).then(data);

test('mystery: the one with most in common, without anything that says who it is', async () => {
  const [a, b, c] = await circle({ name: 'Asha', interests: ['Coffee', 'Travel', 'Music'] }, { name: 'Ravi', interests: ['Coffee', 'Travel', 'Music'], bio: 'Ravi here' }, { name: 'Dev', interests: ['Coffee'], intent: 'friendship' });
  const prompts = await prisma.tbl_prompt_master.findMany({ take: 2 });
  await prisma.tbl_user_prompt_answer.createMany({
    data: [
      { user_id: b.id, prompt_id: prompts[0].prompt_id, answer_text: 'A slow breakfast', display_order: 1, moderation_status: 'approved' },
      { user_id: b.id, prompt_id: prompts[1].prompt_id, answer_text: 'Just call me Ravi', display_order: 2, moderation_status: 'approved' },
    ],
  });
  const res = await today(a);
  assert.equal(res.state, 'ok');
  assert.equal((await prisma.tbl_mystery_pick.findUnique({ where: { pick_id: BigInt(res.pick.id) } })).other_user_id, b.id);
  assert.deepEqual(res.pick.prompts, [{ prompt: prompts[0].prompt_text, answer: 'A slow breakfast' }]);
  assert.ok(res.pick.compatibility.score >= 80 && res.pick.interests.every((i) => i.shared) && res.pick.reasons.length);
  const said = JSON.stringify(res);
  for (const secret of ['Ravi', 'photo', 'userId', String(b.id), b.email]) assert.ok(!said.includes(secret), secret);
  // The same one all day, and the two meet each other.
  assert.equal((await today(a)).pick.id, res.pick.id);
  const back = await prisma.tbl_mystery_pick.findFirst({ where: { user_id: b.id } });
  assert.equal(back.other_user_id, a.id);
  assert.equal((await today(b)).pick.age, res.pick.age);
  assert.ok(c.id);
});

test('mystery: both say yes and it is a match; a no stays between them and the server', async () => {
  const [a, b] = await circle({ name: 'Asha', interests: ['Coffee'] }, { name: 'Ravi', interests: ['Coffee'] });
  const [ofA, ofB] = [await today(a), await today(b)];
  assert.equal((await b.post(`/discovery/mystery/${ofA.pick.id}`, { choice: 'yes' }).expect(404)).body.error.code, 'MYSTERY_OVER', 'not someone else’s');
  const first = data(await a.post(`/discovery/mystery/${ofA.pick.id}`, { choice: 'yes' }).expect(200));
  assert.deepEqual([first.matched, first.match], [false, null]);
  assert.equal((await a.post(`/discovery/mystery/${ofA.pick.id}`, { choice: 'no' }).expect(409)).body.error.code, 'MYSTERY_DECIDED');
  assert.equal((await today(a)).pick.choice, 'yes');
  const second = data(await b.post(`/discovery/mystery/${ofB.pick.id}`, { choice: 'yes' }).expect(200));
  assert.ok(second.matched && second.match.conversationId);
  assert.deepEqual([first.userId, second.userId], [undefined, String(a.id)], 'who it was, with the match and not before');
  assert.equal((await today(b)).state, 'none');

  const [c, d] = await circle({ name: 'Cara' }, { name: 'Dev' });
  const ofC = await today(c);
  await c.post(`/discovery/mystery/${ofC.pick.id}`, { choice: 'no' }).expect(200);
  assert.equal(await prisma.tbl_user_pass_history.count({ where: { actor_user_id: c.id } }), 0);
  assert.ok(data(await c.get('/discovery').expect(200)).items.some((p) => p.userId === String(d.id)), 'they can still meet in Discover');
  assert.equal((await today(d)).pick.choice, null, 'the other one isn’t told');
});

test('mystery: Discover’s rules hold, and nobody comes back or is shown too often', async () => {
  const [a, b] = await circle({ name: 'Asha' }, { name: 'Ravi' });
  const now = new Date();
  assert.equal((await mysteryFor(a.id, now)).state, 'ok');
  // A block ends it at once, also for a "yes".
  const pick = await prisma.tbl_mystery_pick.findFirst({ where: { user_id: a.id } });
  await b.post(`/users/${a.id}/block`).expect(200);
  assert.equal((await mysteryFor(a.id, now)).state, 'none');
  await assert.rejects(() => decideMystery(a.id, pick.pick_id, 'yes', now), { code: 'MYSTERY_GONE' });

  const [c, d] = await circle({ name: 'Cara' }, { name: 'Dev' });
  assert.equal((await mysteryFor(c.id, now)).state, 'ok');
  const tomorrow = new Date(now.getTime() + DAY);
  assert.equal((await mysteryFor(c.id, tomorrow)).state, 'none', 'not the same one again');
  await prisma.tbl_user_profile.update({ where: { user_id: c.id }, data: { discovery_paused: true } });
  assert.equal((await today(c)).state, 'paused');
  assert.equal((await today(d)).state, 'none');

  // Reporting says nothing about who it is either, and closes the card.
  const [r1, r2] = await circle({ name: 'Rhea' }, { name: 'Sam' });
  const { pick: odd } = await today(r1);
  const reasonCode = (await prisma.tbl_report_reason_master.findFirst({ where: { is_activated: true } })).reason_code;
  await r2.post(`/discovery/mystery/${odd.id}/report`, { reasonCode }).expect(404);
  const filed = data(await r1.post(`/discovery/mystery/${odd.id}/report`, { reasonCode, details: 'Rude' }).expect(201));
  assert.deepEqual(Object.keys(filed), ['referenceCode']);
  assert.equal(await prisma.tbl_user_report.count({ where: { reporter_user_id: r1.id, reported_user_id: r2.id } }), 1);
  assert.equal((await today(r1)).pick.choice, 'no');
  assert.equal(await prisma.tbl_user_block.count({ where: { blocker_user_id: r1.id } }), 0);

  // Someone matched already never comes up.
  const [e, f] = await circle({ name: 'Esha' }, { name: 'Farhan' });
  await match(e, f);
  assert.equal((await today(e)).state, 'none');

  await settings({ 'mystery.per_person_max': 1 }, async () => {
    const [g, h, i] = await circle({ name: 'Gita', intent: 'dating' }, { name: 'Hari' }, { name: 'Isha' });
    const { day } = mysteryDay(now);
    await prisma.tbl_mystery_pick.createMany({ data: [{ user_id: h.id, other_user_id: i.id, pick_day: day }] });
    assert.equal((await today(g)).state, 'ok');
    assert.equal((await prisma.tbl_mystery_pick.findFirst({ where: { user_id: g.id } })).other_user_id, h.id);
  });
});

test('mystery: out of likes leaves the card open; the plan, the switch, the data and the clean-up', async () => {
  const [a, b] = await circle({ name: 'Asha' }, { name: 'Ravi' });
  const { pick } = await today(a);
  await settings({ 'likes.free_daily_limit': 1 }, async () => {
    const x = await member({ name: 'Else' });
    await a.post('/discovery/action', { targetUserId: String(x.id), action: 'like' }).expect(200);
    await a.post(`/discovery/mystery/${pick.id}`, { choice: 'yes' }).expect(429);
    assert.equal((await today(a)).pick.choice, null);
  });
  await settings({ 'mystery.enabled': 0 }, async () => {
    assert.equal((await a.get('/discovery/mystery').expect(403)).body.error.code, 'MYSTERY_OFF');
    assert.equal(data(await http.get('/api/v1/config')).features.mysteryMatch, false);
  });
  const free = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'free' } });
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: { ...free.entitlements, mysteryMatch: false } } });
  try {
    assert.equal((await a.get('/discovery/mystery').expect(403)).body.error.code, 'BILLING_UPGRADE_REQUIRED');
  } finally {
    await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: free.entitlements } });
  }
  assert.equal(data(await http.get('/api/v1/config')).features.friendVouch, true);

  const copy = await collectPersonalData(a.id);
  assert.equal(copy.mysteryMatches.length, 1);
  assert.ok(!JSON.stringify(copy.mysteryMatches).includes(String(b.id)));
  await prisma.tbl_mystery_pick.update({ where: { pick_id: BigInt(pick.id) }, data: { pick_day: new Date(Date.now() - 61 * DAY) } });
  await handlers['visits.sweep']();
  assert.equal(await prisma.tbl_mystery_pick.count({ where: { user_id: a.id } }), 0);

  const rows = data(await (await staff()).get('/extras/overview').expect(200)).items;
  assert.ok(rows.find((r) => r.key === 'friendVouch').usage.length === 2 && rows.find((r) => r.key === 'mysteryMatch').usage.length === 2);
});

test('mystery: the day changes at midnight in India', () => {
  const at = (iso) => mysteryDay(new Date(iso));
  assert.equal(at('2026-12-15T18:29:00Z').day.toISOString().slice(0, 10), '2026-12-15');
  assert.equal(at('2026-12-15T18:31:00Z').day.toISOString().slice(0, 10), '2026-12-16');
  assert.equal(at('2026-12-15T18:29:00Z').next.toISOString(), '2026-12-15T18:30:00.000Z');
});
