import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { accountsToLookAt, SIGNALS, weigh } from '../src/modules/safety/accountSignals.js';
import { clearLimits, match, member, prisma, staff } from './setup/app.js';

beforeEach(clearLimits);
const listed = async (m) => (await accountsToLookAt({ limit: 1000 })).find((a) => a.userId === m.id.toString());
const keys = (a) => a?.reasons.map((r) => r.key).sort();
const report = (from, about) => prisma.tbl_user_report.create({ data: { reference_code: `ZR-${from.id}-${about.id}`, reporter_user_id: from.id, reported_user_id: about.id, content_type: 'profile', reason_code: 'other' } });

test('weigh: one weak sign is not enough, verification lowers the score', () => {
  assert.equal(weigh({}).score, 0);
  assert.equal(weigh({ photos: 4 }).score, 1);
  assert.equal(weigh({ scam_messages: 2 }).score, 3);
  assert.equal(weigh({ scam_messages: 2 }, { verified: true }).score, 1);
  assert.deepEqual(weigh({ photos: 3, reports: 2 }).reasons.map((r) => r.key), ['reports', 'photos']);
  for (const s of Object.values(SIGNALS)) assert.ok(s.points(5) > 0 && s.text(5).length > 5);
});

test('an ordinary member, or one with a single report, is not listed', async () => {
  const [quiet, reported, other] = [await member({ bio: `I like long walks, filter coffee and old Hindi films. ${process.pid}` }), await member(), await member()];
  await report(other, reported);
  assert.equal(await listed(quiet), undefined);
  assert.equal(await listed(reported), undefined);
});

test('what an account does adds up, with a reason for each part', async () => {
  const bio = `Message me on telegram, I reply quickly to everyone ${process.pid}`;
  const [a, twin, x, y] = [await member({ bio }), await member({ bio: bio.replace('Message me', 'message  ME') }), await member(), await member()];
  await report(x, a);
  await report(y, a);
  const m = await match(a, x);
  for (let i = 0; i < 2; i++) await m.say(a, 'secret text', { safety_flags: ['payment_request'] });
  const row = await listed(a);
  assert.deepEqual(keys(row), ['bio_contact', 'copied_bio', 'reports', 'scam_messages']);
  assert.equal(row.score, 12);
  assert.match(row.reasons[0].text, /Reported by 2 members/);
  assert.deepEqual(keys(await listed(twin)), ['bio_contact', 'copied_bio']);
  // Old activity stops counting.
  await prisma.$executeRaw`UPDATE tbl_user_report SET created_date = created_date - interval '40 days' WHERE reported_user_id = ${a.id}`;
  assert.ok(!keys(await listed(a)).includes('reports'));
  // Staff already dealt with it.
  await prisma.tbl_user_master.update({ where: { user_id: a.id }, data: { banned_at: new Date() } });
  assert.equal(await listed(a), undefined);
});

test('three accounts on one phone, and a new account liking everyone', async () => {
  const group = [await member(), await member(), await member()];
  const pair = [await member(), await member()];
  for (const m of group) await prisma.tbl_user_session.updateMany({ where: { user_id: m.id }, data: { device_id: `phone-${group[0].id}` } });
  for (const m of pair) await prisma.tbl_user_session.updateMany({ where: { user_id: m.id }, data: { device_id: `phone-${pair[0].id}` } });
  const counts = async (m) => (await accountsToLookAt({ limit: 1000 })).find((a) => a.userId === m.id.toString());
  assert.equal(await counts(group[0]), undefined); // 2 points: a family can share a phone
  const targets = await prisma.$queryRaw`INSERT INTO tbl_user_master (account_status) SELECT 'onboarding'::"AccountStatus" FROM generate_series(1, 200) RETURNING user_id`;
  for (const m of [group[0], pair[0]]) await prisma.tbl_user_like.createMany({ data: targets.map((t) => ({ actor_user_id: m.id, target_user_id: t.user_id })) });
  assert.deepEqual(keys(await counts(group[0])), ['fast_likes', 'shared_device']);
  assert.equal(await counts(pair[0]), undefined); // two accounts on a phone, or liking a lot, isn't enough
});

test('nothing about who someone is, or what they wrote, reaches the list', async () => {
  const [a, x, y] = [await member({ name: 'Kiran', bio: 'x' }), await member(), await member()];
  await report(x, a);
  await report(y, a);
  const admin = await staff('moderator');
  const item = (await admin.get('/safety/accounts').expect(200)).body.data.items.find((i) => i.userId === a.id.toString());
  assert.deepEqual(Object.keys(item).sort(), ['joinedAt', 'name', 'openCaseId', 'reasons', 'score', 'userId', 'verified']);
  await (await staff('finance_operator')).get('/safety/accounts').expect(403);
});

test('staff open one case from the list; the member is not restricted by it', async () => {
  const [a, x, y] = [await member(), await member(), await member()];
  await report(x, a);
  await report(y, a);
  const admin = await staff('moderator');
  const [first, second] = await Promise.all([admin.post(`/safety/accounts/${a.id}/case`, {}), admin.post(`/safety/accounts/${a.id}/case`, {})]);
  assert.deepEqual([first.status, second.status].sort(), [200, 201]);
  assert.equal(first.body.data.caseId, second.body.data.caseId);
  const detail = (await admin.get(`/moderation/cases/${first.body.data.caseId}`).expect(200)).body.data;
  assert.equal(detail.origin, 'account_signals');
  assert.equal(detail.signals.reasons[0].key, 'reports');
  assert.equal((await listed(a)).openCaseId, first.body.data.caseId);
  await a.get('/discovery').expect(200);
  await admin.post(`/safety/accounts/${x.id}/case`, {}).expect(404);
});
