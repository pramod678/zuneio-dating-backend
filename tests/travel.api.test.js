import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { invalidateSettings } from '../src/common/settings.js';
import { collectPersonalData, completeDeletion } from '../src/modules/account/account.service.js';
import { CITIES, cityByCode } from '../src/modules/travel/cities.js';
import { currentTrip, travelSweep } from '../src/modules/travel/travel.service.js';
import { clearLimits, http, match, member, prisma } from './setup/app.js';

const HOME = 'te7ud2'; // where setup/app.js puts everyone (Ahmedabad)
const PARIS = cityByCode('france.paris');
const HOUR = 3_600_000;
let gold;
let product;

before(async () => {
  const plan = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'gold' } });
  product = await prisma.tbl_store_product.findFirst({ where: { platform: 'dev', plan_id: plan.plan_id } });
  gold = await prisma.tbl_subscription_plan.update({ where: { plan_key: 'gold' }, data: { entitlements: { ...plan.entitlements, travelMode: true } } });
});
const setting = async (key, value) => {
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value }, update: { value } });
  invalidateSettings();
};
beforeEach(async () => {
  await clearLimits();
  await prisma.tbl_user_travel.deleteMany();
  await setting('growth.city_gating_enabled', 0);
  // Members of earlier tests and files stay out of Discover.
  await prisma.tbl_user_profile.updateMany({ data: { discovery_paused: true } });
});

let subs = 0;
/** A member whose plan includes travel mode. */
async function traveller(options) {
  const m = await member(options);
  await prisma.tbl_user_subscription.create({
    data: { user_id: m.id, plan_id: gold.plan_id, product_id: product.product_id, platform: 'dev', status: 'active', original_transaction_id: `travel-${process.pid}-${++subs}`, started_at: new Date(), last_verified_at: new Date(), expires_at: new Date(Date.now() + 30 * 24 * HOUR) },
  });
  return m;
}
const local = async (city, options) => {
  const m = await member(options);
  await prisma.tbl_user_location_cell.update({ where: { user_id: m.id }, data: { geohash: city.geohash } });
  return m;
};
const cellOf = async (m) => (await prisma.tbl_user_location_cell.findUnique({ where: { user_id: m.id } }))?.geohash;
const feed = async (m) => (await m.get('/discovery').expect(200)).body.data;
const names = (f) => f.items.map((i) => i.displayName).sort();

test('every city has its own code and a sensible place', () => {
  assert.equal(new Set(CITIES.map((c) => c.code)).size, CITIES.length);
  assert.equal(new Set(CITIES.map((c) => c.geohash)).size, CITIES.length);
  for (const c of CITIES) assert.match(`${c.code} ${c.geohash}`, /^[a-z0-9-]+\.[a-z0-9-]+ [0-9a-z]{5}$/, c.name);
  assert.equal(cityByCode('brazil.sao-paulo').name, 'São Paulo');
  assert.match(cityByCode('india.bengaluru').also, /Bangalore/);
  assert.equal(CITIES.filter((c) => /Turkey/.test(c.also)).length, 3);
});

test('it needs a plan that includes it', async () => {
  const m = await member();
  const view = (await m.get('/me/travel').expect(200)).body.data;
  assert.equal(view.included, false);
  assert.equal(view.trip, null);
  const r = await m.put('/me/travel', { city: PARIS.code, days: 7 }).expect(403);
  assert.equal(r.body.error.code, 'BILLING_UPGRADE_REQUIRED');
  assert.equal(r.body.error.details.feature, 'travelMode');
  assert.equal(await cellOf(m), HOME);
  assert.equal((await http.get('/api/v1/config').expect(200)).body.data.features.travel, true);
});

test('a visitor meets people there, and everyone can see they are visiting', async () => {
  const visitor = await traveller({ name: 'Visitor' });
  const neighbour = await member({ name: 'Neighbour' });
  const parisian = await local(PARIS, { name: 'Parisian' });
  assert.deepEqual(names(await feed(visitor)), ['Neighbour']);

  const trip = (await visitor.put('/me/travel', { city: PARIS.code, days: 7 }).expect(200)).body.data;
  assert.deepEqual(trip.city, { code: PARIS.code, name: 'Paris', country: 'France' });

  const away = await feed(visitor);
  assert.deepEqual(names(away), ['Parisian']);
  assert.equal(away.trip.city.name, 'Paris');
  assert.equal(away.items[0].distanceBand, null); // it would be the distance from the city centre
  assert.equal(away.items[0].visiting, null);

  const seen = (await feed(parisian)).items;
  assert.deepEqual(seen.map((i) => [i.displayName, i.visiting, i.distanceBand]), [['Visitor', 'Paris', 'Visiting Paris']]);
  assert.deepEqual(names(await feed(neighbour)), []);
  // Nothing says where they came from.
  assert.ok(!JSON.stringify([trip, away, seen, (await visitor.get('/me/travel')).body.data.trip]).includes(HOME.slice(0, 4)));

  await visitor.del('/me/travel').expect(200);
  assert.equal(await cellOf(visitor), HOME);
  assert.deepEqual(names(await feed(visitor)), ['Neighbour']);
  assert.equal((await feed(neighbour)).items[0].distanceBand, 'Nearby');
});

test('hiding distance does not hide a visit, and matches see it too', async () => {
  const visitor = await traveller({ name: 'Visitor' });
  const friend = await member();
  await match(visitor, friend);
  await prisma.tbl_user_visibility_setting.create({ data: { user_id: visitor.id, hidden_fields: ['distance'] } });
  await visitor.put('/me/travel', { city: PARIS.code, days: 3 }).expect(200);
  const parisian = await local(PARIS);
  assert.equal((await feed(parisian)).items[0].visiting, 'Paris');
  assert.equal((await friend.get(`/users/${visitor.id}/profile`).expect(200)).body.data.visiting, 'Paris');
  assert.equal((await visitor.get('/me/preview').expect(200)).body.data.distanceBand, 'Visiting Paris');
});

test('home follows the phone during a trip, and a change of city keeps it', async () => {
  const m = await traveller();
  await m.put('/me/travel', { city: PARIS.code, days: 7 }).expect(200);
  await m.put('/me/location', { latitude: 19.08, longitude: 72.88 }).expect(200); // their phone is in Mumbai
  assert.equal(await cellOf(m), PARIS.geohash);
  await m.put('/me/travel', { city: 'japan.tokyo', days: 7 }).expect(200);
  assert.equal(await cellOf(m), cityByCode('japan.tokyo').geohash);
  await m.del('/me/travel').expect(200);
  assert.equal(await cellOf(m), cityByCode('india.mumbai').geohash);
  // Ending twice is harmless.
  assert.equal((await m.del('/me/travel').expect(200)).body.data.ended, false);
  await m.put('/me/location', { latitude: 28.61, longitude: 77.21 }).expect(200);
  assert.equal(await cellOf(m), cityByCode('india.delhi').geohash);
});

test('a trip that is over ends on the next visit, or by the sweep', async () => {
  const [a, b, c] = [await traveller(), await traveller(), await traveller()];
  for (const m of [a, b, c]) await m.put('/me/travel', { city: PARIS.code, days: 1 }).expect(200);
  await prisma.tbl_user_travel.updateMany({ where: { user_id: { in: [a.id, b.id] } }, data: { ends_at: new Date(Date.now() - HOUR) } });
  assert.equal((await feed(a)).trip, null);
  assert.equal(await cellOf(a), HOME);
  assert.deepEqual(await travelSweep(), { ended: 1 });
  assert.deepEqual([await cellOf(b), await cellOf(c)], [HOME, PARIS.geohash]);
  assert.equal((await currentTrip(c.id)).city.name, 'Paris');
});

test('location updates and trips at the same moment never lose the way home', async () => {
  const m = await traveller();
  const mumbai = cityByCode('india.mumbai').geohash;
  for (let i = 0; i < 5; i++) {
    await Promise.all([m.put('/me/travel', { city: PARIS.code, days: 2 }).expect(200), m.put('/me/location', { latitude: 19.08, longitude: 72.88 }).expect(200)]);
    assert.equal(await cellOf(m), PARIS.geohash);
    await Promise.all([m.del('/me/travel').expect(200), m.put('/me/location', { latitude: 19.08, longitude: 72.88 }).expect(200)]);
    assert.equal(await cellOf(m), mumbai);
    await clearLimits();
  }
});

test('turning location off ends the trip and deletes both areas', async () => {
  const m = await traveller();
  await m.put('/me/location', { latitude: 23.02, longitude: 72.57 }).expect(200);
  await m.put('/me/travel', { city: PARIS.code, days: 7 }).expect(200);
  await m.put('/me/account/consents', { purpose: 'location', granted: false }).expect(200);
  assert.equal(await cellOf(m), undefined);
  assert.equal(await prisma.tbl_user_travel.count({ where: { user_id: m.id } }), 0);
  assert.equal((await m.put('/me/travel', { city: PARIS.code, days: 7 }).expect(409)).body.error.code, 'TRAVEL_NO_LOCATION');
});

test('what can’t be asked for', async () => {
  const m = await traveller();
  assert.equal((await m.put('/me/travel', { city: 'atlantis.atlantis', days: 7 }).expect(404)).body.error.code, 'TRAVEL_CITY_UNKNOWN');
  for (const days of [0, 31, 1.5]) await m.put('/me/travel', { city: PARIS.code, days }).expect(400);
  await m.put('/me/location', { latitude: 48.86, longitude: 2.35 }).expect(200);
  assert.equal((await m.put('/me/travel', { city: PARIS.code, days: 7 }).expect(400)).body.error.code, 'TRAVEL_ALREADY_THERE');
  for (let i = 0; i < 9; i++) await m.put('/me/travel', { city: 'italy.rome', days: 7 });
  assert.equal((await m.put('/me/travel', { city: 'italy.rome', days: 7 }).expect(429)).body.error.code, 'TRAVEL_RATE_LIMITED');
});

test('during a city-by-city launch, only open cities are on offer', async () => {
  const made = [];
  const launch = async (name, geohash, status) => made.push((await prisma.tbl_city_master.create({ data: { name: `${name} ${process.pid}`, center_geohash: geohash, radius_km: 30, status, launch_threshold: 10 } })).city_id);
  await launch('Home', cityByCode('india.ahmedabad').geohash, 'open');
  await launch('Paris', PARIS.geohash, 'open');
  await launch('Rome', cityByCode('italy.rome').geohash, 'waitlist');
  try {
    const m = await traveller();
    await m.put('/me/location', { latitude: 23.02, longitude: 72.57 }).expect(200);
    await setting('growth.city_gating_enabled', 1);
    const offered = (await m.get('/me/travel').expect(200)).body.data.cities.map((c) => c.code);
    assert.ok(offered.includes(PARIS.code));
    assert.ok(!offered.includes('italy.rome') && !offered.includes('japan.tokyo'));
    await m.put('/me/travel', { city: 'italy.rome', days: 7 }).expect(404);
    await m.put('/me/travel', { city: PARIS.code, days: 7 }).expect(200);
    // Their place stays with the home city.
    assert.equal((await prisma.tbl_city_waitlist.findUnique({ where: { user_id: m.id } })).city_id, made[0]);
  } finally {
    await setting('growth.city_gating_enabled', 0);
    await prisma.tbl_city_waitlist.deleteMany({ where: { city_id: { in: made } } });
    await prisma.tbl_city_master.deleteMany({ where: { city_id: { in: made } } });
  }
});

test('the trip is in the data export, and goes with the account', async () => {
  const m = await traveller();
  await m.put('/me/travel', { city: PARIS.code, days: 7 }).expect(200);
  assert.equal((await collectPersonalData(m.id)).trip.city.name, 'Paris');
  const r = await prisma.tbl_user_deletion_request.create({ data: { user_id: m.id, previous_status: 'active', due_at: new Date(Date.now() - HOUR) } });
  assert.equal(await completeDeletion(r.request_id), true);
  assert.equal(await prisma.tbl_user_travel.count({ where: { user_id: m.id } }), 0);
});
