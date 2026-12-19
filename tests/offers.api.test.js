import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { invalidateSettings } from '../src/common/settings.js';
import { clearLimits, http, member, prisma, redis, staff } from './setup/app.js';

const DAY = 86_400_000;
const inDays = (n) => new Date(Date.now() + n * DAY);
const data = (r) => r.body.data;
const code = (r) => r.body.error.code;
const RUN = Date.now().toString(36);

let admin;
let city;
let far;

const setting = async (key, value) => {
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value }, update: { value } });
  invalidateSettings();
};
const body = (extra = {}) => ({ kind: 'date', partner: 'Riverfront Cafe', title: 'Two coffees for one', about: 'On weekdays before noon, for two people.', startsAt: inDays(-1), endsAt: inDays(10), code: 'ZUNEIO2', published: true, ...extra });
const add = async (extra) => data(await admin.post('/offers', body(extra)).expect(201));
const list = async (m, query = '') => data(await m.get(`/offers${query}`).expect(200));
const titles = async (m, query) => (await list(m, query)).items.map((o) => o.title);

before(async () => {
  admin = await staff();
  // Members in these tests live in Ahmedabad (te7ud2).
  city = await prisma.tbl_city_master.create({ data: { name: `Ahmedabad o${RUN}`, center_geohash: 'te7ud', radius_km: 5 } });
  far = await prisma.tbl_city_master.create({ data: { name: `Pune o${RUN}`, center_geohash: 'tek3k', radius_km: 30 } });
});
after(async () => {
  await prisma.tbl_partner_offer.deleteMany();
  await prisma.tbl_city_master.deleteMany({ where: { city_id: { in: [city.city_id, far.city_id] } } });
  await prisma.tbl_app_setting.deleteMany({ where: { setting_key: 'offers.enabled' } });
});
beforeEach(async () => {
  await clearLimits();
  const keys = await redis.keys('offer:*');
  if (keys.length) await redis.del(keys);
  await prisma.tbl_partner_offer.deleteMany();
  await setting('offers.enabled', 1);
});

test('hidden until an offer is live, and when it is switched off', async () => {
  const m = await member();
  const on = async () => data(await http.get('/api/v1/config').expect(200)).features.partnerOffers;
  assert.equal(await on(), false);
  await add({ published: false });
  await add({ startsAt: inDays(2) });
  await add({ startsAt: inDays(-9), endsAt: inDays(-1) });
  assert.equal(await on(), false);
  assert.deepEqual(await titles(m), []);
  const live = await add();
  assert.equal(await on(), true);
  assert.deepEqual(await titles(m), ['Two coffees for one']);
  await setting('offers.enabled', 0);
  assert.equal(await on(), false);
  for (const r of [await m.get('/offers'), await m.get(`/offers/${live.id}`), await m.post(`/offers/${live.id}/use`)]) assert.equal(code(r), 'OFFERS_OFF');
});

test('mine is my city first, then everywhere; other cities and kinds are left out', async () => {
  const m = await member();
  await add({ title: 'Everywhere', order: 0 });
  await add({ title: 'In my city', cityId: city.city_id.toString(), order: 5 });
  await add({ title: 'Far away', cityId: far.city_id.toString() });
  await add({ title: 'Roses', kind: 'gift', order: 9 });
  assert.deepEqual(await titles(m), ['In my city', 'Everywhere', 'Roses']);
  assert.deepEqual(await titles(m, '?kind=gift'), ['Roses']);
  assert.equal((await m.get('/offers?kind=cars')).status, 400);
  // Zuneio doesn't know where they are: everything, each with its city.
  await prisma.tbl_user_location_cell.deleteMany({ where: { user_id: m.id } });
  const all = await list(m);
  assert.equal(all.myCityId, null);
  assert.equal(all.items.length, 4);
  assert.equal(all.items.find((o) => o.title === 'Far away').city.name, far.name);
});

test('the list says whose it is and whether they pay, and the code only when asked for', async () => {
  const m = await member();
  const o = await add({ paid: true, url: 'https://cafe.example/zuneio', terms: 'One for each table.' });
  const [seen] = (await list(m)).items;
  assert.equal(seen.label, 'Paid partnership');
  assert.equal(seen.partner, 'Riverfront Cafe');
  assert.deepEqual([seen.hasCode, seen.hasPage, seen.locked], [true, true, false]);
  assert.doesNotMatch(JSON.stringify(seen), /ZUNEIO2|cafe\.example/);
  assert.doesNotMatch(JSON.stringify(data(await m.get(`/offers/${o.id}`).expect(200))), /ZUNEIO2|cafe\.example/);
  assert.deepEqual(data(await m.post(`/offers/${o.id}/use`).expect(200)), { code: 'ZUNEIO2', url: 'https://cafe.example/zuneio' });
  await admin.patch(`/offers/${o.id}`, { paid: false }).expect(200);
  assert.equal((await list(m)).items[0].label, 'Partner offer');
});

test('one kept for plans shows what it is, and opens only with the plan', async () => {
  const m = await member();
  const o = await add({ planOnly: true });
  assert.equal((await list(m)).items[0].locked, true);
  assert.equal(code(await m.post(`/offers/${o.id}/use`).expect(403)), 'BILLING_UPGRADE_REQUIRED');
  const free = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'free' } });
  await prisma.tbl_subscription_plan.update({ where: { plan_id: free.plan_id }, data: { entitlements: { ...free.entitlements, partnerOffers: true } } });
  try {
    assert.equal((await list(m)).items[0].locked, false);
    assert.equal(data(await m.post(`/offers/${o.id}/use`).expect(200)).code, 'ZUNEIO2');
  } finally {
    await prisma.tbl_subscription_plan.update({ where: { plan_id: free.plan_id }, data: { entitlements: free.entitlements } });
  }
});

test('staff see how often it was opened and used, once a day for each member, and never by whom', async () => {
  const [a, b] = [await member(), await member()];
  const o = await add();
  for (const m of [a, a, b]) await m.get(`/offers/${o.id}`).expect(200);
  for (let i = 0; i < 2; i += 1) await a.post(`/offers/${o.id}/use`).expect(200);
  const [seen] = data(await admin.get('/offers').expect(200)).items;
  assert.deepEqual([seen.opened, seen.used], [2, 1]);
  assert.doesNotMatch(JSON.stringify(seen), new RegExp(a.id.toString()));
  for (const key of await redis.keys('offer:*')) assert.ok((await redis.ttl(key)) > 0);
});

test('one that ended or was withdrawn can’t be opened or used', async () => {
  const m = await member();
  const o = await add();
  await admin.patch(`/offers/${o.id}`, { published: false }).expect(200);
  for (const r of [await m.get(`/offers/${o.id}`), await m.post(`/offers/${o.id}/use`)]) assert.equal(code(r), 'OFFER_GONE');
  await admin.patch(`/offers/${o.id}`, { published: true, startsAt: inDays(-5), endsAt: inDays(-1) }).expect(200);
  assert.equal(code(await m.get(`/offers/${o.id}`).expect(404)), 'OFFER_GONE');
});

test('an offer can’t be half right', async () => {
  const bad = async (extra) => assert.equal((await admin.post('/offers', body(extra))).status, 400, JSON.stringify(extra));
  await bad({ code: null });
  await bad({ endsAt: inDays(-2) });
  await bad({ cityId: '999999999' });
  await bad({ url: 'http://cafe.example' });
  await bad({ url: 'javascript:alert(1)' });
  await bad({ icon: 'no-such-icon' });
  await bad({ title: 'Two\nlines' });
  await bad({ surprise: true });
  const o = await add({ code: null, url: 'https://cafe.example' });
  assert.equal((await admin.patch(`/offers/${o.id}`, { url: null })).status, 400);
});

test('staff: what is on and what ended, deleting only what nobody saw, and who may', async () => {
  const m = await member();
  const draft = await add({ title: 'Draft', published: false });
  const later = await add({ title: 'Later', startsAt: inDays(2) });
  const live = await add({ title: 'Live' });
  await add({ title: 'Over', startsAt: inDays(-5), endsAt: inDays(-1) });
  const view = async (v) => data(await admin.get(`/offers?view=${v}`).expect(200)).items.map((o) => [o.title, o.status]);
  assert.deepEqual((await view('current')).sort(), [['Draft', 'draft'], ['Later', 'scheduled'], ['Live', 'live']]);
  assert.deepEqual(await view('ended'), [['Over', 'ended']]);

  assert.equal(code(await admin.del(`/offers/${live.id}`).expect(409)), 'OFFER_IN_USE');
  await m.get(`/offers/${live.id}`).expect(200);
  await admin.patch(`/offers/${live.id}`, { published: false }).expect(200);
  assert.equal(code(await admin.del(`/offers/${live.id}`).expect(409)), 'OFFER_IN_USE');
  await admin.del(`/offers/${draft.id}`).expect(200);
  const log = await prisma.tbl_audit_log.findMany({ where: { object_type: 'partner_offer', object_id: draft.id }, orderBy: { audit_id: 'asc' } });
  assert.deepEqual(log.map((l) => l.action), ['offer.drafted', 'offer.deleted']);

  const support = await staff('support_agent');
  await support.get('/offers').expect(403);
  await support.patch(`/offers/${later.id}`, { title: 'Mine now' }).expect(403);
  assert.match(JSON.stringify(data(await admin.get('/extras/overview').expect(200))), /"partnerOffers"/);
});
