import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { invalidateSettings } from '../src/common/settings.js';
import { collectPersonalData, completeDeletion } from '../src/modules/account/account.service.js';
import { collect, DAILY_POINTS, rewardsView, streakOf } from '../src/modules/rewards/rewards.service.js';
import { clearLimits, http, match, member, prisma, staff } from './setup/app.js';

const DAY = 86_400_000;
const IST = 330;
const setting = async (key, value) => {
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value }, update: { value } });
  invalidateSettings();
};
beforeEach(async () => {
  await clearLimits();
  await setting('rewards.enabled', 1);
  await setting('safety.checkin_enabled', 0);
});

const look = async (m) => (await m.get(`/me/rewards?utcOffsetMinutes=${IST}`).expect(200)).body.data;
const take = (m) => m.post('/me/rewards/collect', { utcOffsetMinutes: IST });
const spend = (m, item, seen) => m.post('/me/rewards/redeem', { item, seen, utcOffsetMinutes: IST });
const give = (m, points) => prisma.tbl_reward_entry.create({ data: { user_id: m.id, entry_key: `test:${points}`, points } });

test('days in a row', () => {
  const today = '2026-03-01';
  assert.equal(streakOf([], today), 0);
  assert.equal(streakOf(['2026-03-01', '2026-02-28', '2026-02-27', '2026-02-25'], today), 3);
  assert.equal(streakOf(['2026-02-28'], today), 1); // still alive until the day is over
  assert.equal(streakOf(['2026-02-27', '2026-02-26'], today), 0);
});

test('off until an administrator switches it on', async () => {
  await setting('rewards.enabled', 0);
  const m = await member();
  assert.deepEqual(await look(m), { available: false });
  await take(m).expect(403);
  await spend(m, 'boost', 0).expect(403);
  assert.equal((await http.get('/api/v1/config').expect(200)).body.data.features.rewards, false);
});

test('once a day, however often or fast the button is pressed', async () => {
  const m = await member();
  assert.deepEqual([(await look(m)).waiting, (await look(m)).canCollect], [5, true]);
  const all = await Promise.all([take(m), take(m), take(m), take(m)]);
  assert.deepEqual(all.map((r) => r.status), [200, 200, 200, 200]);
  assert.equal(all.reduce((n, r) => n + r.body.data.added, 0), 5);
  const after = await look(m);
  assert.deepEqual([after.points, after.streak, after.collectedToday, after.waiting, after.canCollect], [5, 1, true, 0, false]);
});

test('a week grows day by day, starts again, and a missed day ends it', async () => {
  const m = await member();
  const start = Date.UTC(2026, 1, 25, 12);
  const on = (day) => collect(m.id, IST, new Date(start + day * DAY));
  for (let d = 0; d < 6; d++) assert.equal((await on(d)).added, DAILY_POINTS[d], `day ${d + 1}`);
  assert.equal((await on(6)).added, DAILY_POINTS[6] + 20); // and the "One week" badge
  const eighth = await on(7);
  assert.deepEqual([eighth.added, eighth.streak], [DAILY_POINTS[0], 8]);
  const later = await rewardsView(m.id, IST, new Date(start + 9 * DAY));
  assert.deepEqual([later.streak, later.waiting], [0, DAILY_POINTS[0]]);
  // Badges stay once earned.
  assert.ok(later.badges.find((b) => b.key === 'week').collectedAt);
});

test('the day is the member’s own, and changing the clock back gains nothing', async () => {
  const m = await member();
  const evening = new Date('2026-05-10T20:00:00Z'); // already the 11th in India
  assert.equal((await collect(m.id, IST, evening)).added, 5);
  assert.equal((await collect(m.id, 0, evening)).added, 0);
  assert.equal((await collect(m.id, IST, new Date('2026-05-11T17:00:00Z'))).added, 0);
  assert.equal((await collect(m.id, IST, new Date('2026-05-11T19:00:00Z'))).added, 5); // the 12th: day two
});

test('badges come from real things, once; swiping and messaging earn nothing', async () => {
  const [a, b] = [await member(), await member()];
  await take(a).expect(200);
  await a.post('/discovery/action', { targetUserId: String(b.id), action: 'like' }).expect(200);
  const m = await match(a, await member());
  for (let i = 0; i < 5; i++) await m.say(a, `hello ${i}`);
  assert.deepEqual([(await look(a)).points, (await look(a)).canCollect], [5, false]);

  await prisma.tbl_user_personality.create({ data: { user_id: a.id, answers: {}, traits: {}, quiz_version: 1 } });
  await prisma.tbl_user_master.update({ where: { user_id: a.id }, data: { photo_verified_at: new Date() } });
  const waiting = await look(a);
  assert.deepEqual(waiting.badges.filter((x) => x.waiting).map((x) => [x.key, x.points]), [['quiz', 20], ['verified', 0]]);
  assert.equal(waiting.waiting, 20);
  assert.equal((await take(a)).body.data.added, 20);
  // Deleting the quiz and answering again pays nothing more.
  await prisma.tbl_user_personality.delete({ where: { user_id: a.id } });
  await prisma.tbl_user_personality.create({ data: { user_id: a.id, answers: {}, traits: {}, quiz_version: 1 } });
  assert.equal((await take(a)).body.data.added, 0);
  // The safety contact badge shows only while check-ins are on.
  assert.ok(!(await look(a)).badges.some((x) => x.key === 'contact'));
  await setting('safety.checkin_enabled', 1);
  assert.ok((await look(a)).badges.some((x) => x.key === 'contact'));
});

test('points buy a Super Like or a Boost, and nobody pays twice', async () => {
  const m = await member();
  await give(m, 250);
  const { shop } = await look(m);
  assert.deepEqual(shop, [{ item: 'super_like', points: 100 }, { item: 'boost', points: 400 }]);
  assert.equal((await spend(m, 'boost', 250).expect(400)).body.error.code, 'REWARDS_NOT_ENOUGH');
  const both = await Promise.all([spend(m, 'super_like', 250), spend(m, 'super_like', 250)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const after = await look(m);
  assert.deepEqual([after.points, after.have.superLike], [150, 1]);
  const credit = await prisma.tbl_user_credit.findFirst({ where: { user_id: m.id } });
  assert.deepEqual([credit.source, credit.quantity, credit.credit_type], ['rewards', 1, 'super_like']);
  assert.ok(credit.expires_at > new Date());
  await spend(m, 'plan', 150).expect(400);
});

test('staff see totals, and only those who manage limits', async () => {
  const admin = await staff();
  const totals = async () => (await admin.get('/rewards/overview').expect(200)).body.data;
  const before = await totals();
  const m = await member();
  await give(m, 100);
  await spend(m, 'super_like', 100).expect(200);
  await give(m, 7);
  const after = await totals();
  assert.deepEqual(['members', 'earned', 'spent', 'unspent'].map((k) => after[k] - before[k]), [1, 107, 100, 7]);
  assert.equal(after.given.superLikes - before.given.superLikes, 1);
  assert.equal(after.weekPoints, 90);
  await (await staff('moderator')).get('/rewards/overview').expect(403);
  await admin.put('/config/settings/rewards.boost_points', { value: 5 }).expect(400);
});

test('points are in the data export, and go with the account', async () => {
  const m = await member();
  await take(m).expect(200);
  const { rewardPoints } = await collectPersonalData(m.id);
  assert.equal(rewardPoints.length, 1);
  assert.match(rewardPoints[0].for, /^daily:\d{4}-\d\d-\d\d$/);
  const r = await prisma.tbl_user_deletion_request.create({ data: { user_id: m.id, previous_status: 'active', due_at: new Date(Date.now() - 1000) } });
  assert.equal(await completeDeletion(r.request_id), true);
  assert.equal(await prisma.tbl_reward_entry.count({ where: { user_id: m.id } }), 0);
});
