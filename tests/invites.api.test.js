import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { invalidateSettings } from '../src/common/settings.js';
import { collectPersonalData } from '../src/modules/account/account.service.js';
import { payInvites } from '../src/modules/growth/inviteRewards.js';
import { clearLimits, http, member, prisma, staff } from './setup/app.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const setting = async (key, value) => {
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value }, update: { value } });
  invalidateSettings();
};
beforeEach(async () => {
  await clearLimits();
  await setting('rewards.enabled', 1);
  await setting('rewards.invite_points', 200);
  await setting('rewards.invite_friend_points', 50);
  await setting('rewards.invite_monthly_max', 20);
  await setting('growth.city_gating_enabled', 0);
  await setting('verification.onboarding_mode', 0);
  // Friends from other tests in this file don't count again.
  await prisma.tbl_invite_redemption.updateMany({ data: { redeemed_at: new Date(Date.now() - 365 * DAY) } });
});

const invite = async (m) => (await m.get('/growth/invite').expect(200)).body.data;
const use = (m, code) => m.post('/growth/invites/redeem', { code });
const points = async (m) => (await prisma.tbl_reward_entry.aggregate({ where: { user_id: m.id }, _sum: { points: true } }))._sum.points ?? 0;
const notices = (m) => prisma.tbl_notification.findMany({ where: { user_id: m.id }, orderBy: { notification_id: 'asc' } });
const phone = (m, id) => prisma.tbl_user_session.updateMany({ where: { user_id: m.id }, data: { device_id: id } });

/** A friend who used the code `hoursAgo` hours ago and was last here `seenAfter` hours after that. */
async function friendOf(owner, { hoursAgo = 48, seenAfter = 30, joinedDaysBefore = 0, ...who } = {}) {
  const f = await member(who);
  await use(f, (await invite(owner)).code).expect(200);
  const at = new Date(Date.now() - hoursAgo * HOUR);
  await prisma.tbl_invite_redemption.update({ where: { user_id: f.id }, data: { redeemed_at: at } });
  await prisma.tbl_user_master.update({ where: { user_id: f.id }, data: { created_date: new Date(at.getTime() - joinedDaysBefore * DAY - HOUR), last_active_at: new Date(at.getTime() + seenAfter * HOUR) } });
  return f;
}

test('the invite has a link that works without any set-up', async () => {
  const m = await member();
  const mine = await invite(m);
  assert.match(mine.code, /^[A-Z2-9]{8}$/);
  assert.equal(mine.link, `http://localhost:4999/i/${mine.code}`);
  assert.deepEqual([mine.unlimited, mine.canEnter, mine.used], [true, true, 0]);
  assert.deepEqual(mine.earn, { points: 200, friendPoints: 50, monthlyMax: 20, friends: 0, earned: 0 });
  assert.equal((await invite(m)).code, mine.code);
});

test('a friend who settles in earns points for both, once', async () => {
  const owner = await member();
  const friend = await friendOf(owner);
  assert.equal(await points(owner), 0); // using the code alone pays nothing
  const runs = await Promise.all([payInvites(), payInvites(), payInvites()]);
  assert.equal(runs.reduce((n, r) => n + r.paid, 0), 1);
  assert.equal((await payInvites()).paid, 0);
  assert.deepEqual([await points(owner), await points(friend)], [200, 50]);
  const { earn, used } = await invite(owner);
  assert.deepEqual([earn.friends, earn.earned, used], [1, 200, 1]);
  assert.deepEqual((await notices(owner)).map((n) => n.title), ['Your invite was used', 'You earned 200 points']);
  assert.deepEqual((await notices(friend)).map((n) => n.title), ['50 points for you']);
});

test('nobody earns for a friend who isn’t really here', async () => {
  const owner = await member();
  const friends = {
    'no approved photo yet': await friendOf(owner, { eligible: false }),
    'used the code today': await friendOf(owner, { hoursAgo: 5, seenAfter: 4 }),
    'never came back': await friendOf(owner, { seenAfter: 2 }),
    'a member for a month already': await friendOf(owner, { joinedDaysBefore: 30 }),
    'too long ago': await friendOf(owner, { hoursAgo: 61 * 24 }),
  };
  const banned = await friendOf(owner);
  await prisma.tbl_user_master.update({ where: { user_id: banned.id }, data: { banned_at: new Date() } });
  assert.equal((await payInvites()).paid, 0);
  for (const [why, f] of Object.entries(friends)) assert.equal(await points(f), 0, why);
  assert.equal(await points(owner), 0);
  // The photo is approved later: now they count.
  await prisma.tbl_user_master.update({ where: { user_id: friends['no approved photo yet'].id }, data: { discovery_eligible: true } });
  assert.equal((await payInvites()).paid, 1);
});

test('where the face scan is required, a friend counts after passing it', async () => {
  const owner = await member();
  const friend = await friendOf(owner);
  await setting('verification.onboarding_mode', 2);
  assert.equal((await payInvites()).paid, 0);
  await prisma.tbl_user_master.update({ where: { user_id: friend.id }, data: { photo_verified_at: new Date() } });
  assert.equal((await payInvites()).paid, 1);
});

test('one phone is one person: no points for inviting yourself, or for many sign-ups on one phone', async () => {
  const owner = await member();
  await phone(owner, `own-${owner.id}`);
  const self = await friendOf(owner);
  await phone(self, `own-${owner.id}`);
  assert.equal((await payInvites()).paid, 0);
  const [first, second] = [await friendOf(owner), await friendOf(owner)];
  for (const f of [first, second]) await phone(f, `shared-${owner.id}`);
  assert.equal((await payInvites()).paid, 1);
  assert.equal((await payInvites()).paid, 0);
  assert.equal(await points(owner), 200);
});

test('a banned inviter earns nothing', async () => {
  const owner = await member();
  await friendOf(owner);
  await prisma.tbl_user_master.update({ where: { user_id: owner.id }, data: { banned_at: new Date() } });
  assert.equal((await payInvites()).paid, 0);
});

test('past the monthly maximum, friends wait for the next month', async () => {
  await setting('rewards.invite_monthly_max', 2);
  const owner = await member();
  for (let i = 0; i < 3; i++) await friendOf(owner);
  assert.equal((await payInvites()).paid, 2);
  assert.equal((await payInvites()).paid, 0);
  assert.equal(await points(owner), 400);
  assert.equal((await payInvites(new Date(Date.now() + 31 * DAY))).paid, 1);
});

test('rewards off: inviting works, nothing is earned or promised', async () => {
  await setting('rewards.enabled', 0);
  const owner = await member();
  await friendOf(owner);
  assert.equal((await invite(owner)).earn, null);
  assert.deepEqual(await payInvites(), { paid: 0 });
  assert.equal((await notices(owner))[0].body, 'Someone joined Zuneio with your invite. Thank you!');
});

test('a code runs out only while cities open one by one', async () => {
  const owner = await member();
  const { code } = await invite(owner);
  await prisma.tbl_invite_code.update({ where: { code }, data: { max_uses: 1 } });
  await use(await member(), code).expect(200);
  await use(await member(), code).expect(200);
  assert.deepEqual([(await invite(owner)).used, (await invite(owner)).usesLeft], [2, 1]);
  await setting('growth.city_gating_enabled', 1);
  assert.equal((await use(await member(), code).expect(400)).body.error.code, 'GROWTH_INVITE_INVALID');
  const mine = await invite(owner);
  assert.deepEqual([mine.unlimited, mine.usesLeft], [false, 0]);
  // Staff codes keep their limit either way.
  await setting('growth.city_gating_enabled', 0);
  await prisma.tbl_invite_code.create({ data: { code: `COHORT${process.pid}`, kind: 'cohort', max_uses: 1 } });
  await use(await member(), `COHORT${process.pid}`).expect(200);
  await use(await member(), `COHORT${process.pid}`).expect(400);
});

test('people still signing up can enter a code, and nothing else under /growth', async () => {
  const owner = await member();
  const { code } = await invite(owner);
  const fresh = await member();
  await prisma.tbl_user_master.update({ where: { user_id: fresh.id }, data: { account_status: 'onboarding' } });
  await fresh.get('/growth/invite').expect(403);
  await use(fresh, 'NOPE2345').expect(400);
  await use(fresh, `${code.slice(0, 4)}-${code.slice(4).toLowerCase()}`).expect(200);
  assert.equal((await use(fresh, code).expect(409)).body.error.code, 'GROWTH_INVITE_ALREADY_REDEEMED');
  assert.equal((await use(owner, code).expect(400)).body.error.code, 'GROWTH_INVITE_INVALID'); // your own
  await http.post('/api/v1/growth/invites/redeem').send({ code }).expect(401);
});

test('who can still enter a code', async () => {
  const old = await member();
  await prisma.tbl_user_master.update({ where: { user_id: old.id }, data: { created_date: new Date(Date.now() - 30 * DAY) } });
  assert.equal((await invite(old)).canEnter, false);
  await setting('growth.city_gating_enabled', 1); // there it still gives early access
  assert.equal((await invite(old)).canEnter, true);
  await use(old, (await invite(await member())).code).expect(200);
  assert.equal((await invite(old)).canEnter, false);
});

test('the shared page shows the code it was given, and gives nothing away', async () => {
  const { code } = await invite(await member());
  const real = await http.get(`/i/${code}`).expect(200);
  const made = await http.get('/i/ZZZZ9999').expect(200);
  assert.equal(real.text.replaceAll(code, '#').replaceAll(`${code.slice(0, 4)}-${code.slice(4)}`, '#'), made.text.replaceAll('ZZZZ9999', '#').replaceAll('ZZZZ-9999', '#'));
  assert.match(real.text, /og:image" content="http:\/\/localhost:4999\/i\/card\.jpg"/);
  assert.match(real.text, /play\.google\.com/);
  assert.ok(!/<script/i.test(real.text));
  const nasty = await http.get(`/i/${encodeURIComponent('"><script>x')}`).expect(200);
  assert.ok(!/<script/i.test(nasty.text) && nasty.text.includes('SCRIPTX'));
  await http.get('/i/AB').expect(404);
  const card = await http.get('/i/card.jpg').expect(200);
  assert.equal(card.headers['content-type'], 'image/jpeg');
  // Link previews fetch it from other sites.
  assert.equal(card.headers['cross-origin-resource-policy'], 'cross-origin');
});

test('the page links to the stores of the live releases', async () => {
  const make = (is_live, store_url) => prisma.tbl_app_release.create({ data: { platform: 'ios', version: '9.9.9', build_number: is_live ? 1 : 2, is_live, store_url } });
  const rows = [await make(true, 'https://apps.apple.com/app/id1?a=1&b=2'), await make(false, 'https://apps.apple.com/app/draft')];
  const page = (await http.get('/i/ABCD2345').expect(200)).text;
  assert.ok(page.includes('https://apps.apple.com/app/id1?a=1&#38;b=2') && !page.includes('draft'));
  await prisma.tbl_app_release.deleteMany({ where: { release_id: { in: rows.map((r) => r.release_id) } } });
});

test('the export says a friend was invited, not who; staff see totals', async () => {
  const admin = await staff();
  const totals = async () => (await admin.get('/rewards/overview').expect(200)).body.data.invites;
  const before = await totals();
  const owner = await member();
  const friend = await friendOf(owner);
  await payInvites();
  const { rewardPoints } = await collectPersonalData(owner.id);
  assert.deepEqual(rewardPoints.map((r) => [r.for, r.points]), [['invited a friend', 200]]);
  assert.ok(!JSON.stringify(await invite(owner)).includes(String(friend.id)));
  const after = await totals();
  assert.deepEqual([after.friends - before.friends, after.points, after.friendPoints, after.monthlyMax], [1, 200, 50, 20]);
  await admin.put('/config/settings/rewards.invite_points', { value: -1 }).expect(400);
  await admin.put('/config/settings/rewards.invite_points', { value: 300 }).expect(200);
});
