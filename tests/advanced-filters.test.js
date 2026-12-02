import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { onboardedMember, prisma } from './helpers.js';
import { devPurchaseToken } from '../src/providers/billing/devBilling.js';

const V1 = '/api/v1';
// Places no other test uses, so each feed holds only this file's members.
const LEH = { latitude: 34.1526, longitude: 77.5771 };
const GANGTOK = { latitude: 27.3389, longitude: 88.6065 };
const PORT_BLAIR = { latitude: 11.6234, longitude: 92.7265 };

const basePrefs = { intent: 'dating', ageMin: 18, ageMax: 99, distanceKm: 50, genderPreferences: [], intentPreferences: [] };
const premium = (m) =>
  m.api.post(`${V1}/purchases/verify`).send({ platform: 'dev', productId: 'zuneio.premium.monthly', purchaseToken: devPurchaseToken('zuneio.premium.monthly') }).expect(200);
const feedIds = async (m) => {
  const feed = (await m.api.get(`${V1}/discovery`).expect(200)).body.data;
  return { ids: new Set(feed.items.map((i) => i.userId)), filtersApplied: feed.filtersApplied, state: feed.state };
};

describe('Advanced discovery filters (plan feature advancedFilters)', () => {
  it('free members can’t turn filters on, but saving with them off still works', async () => {
    const m = await onboardedMember({ location: PORT_BLAIR });
    const refused = await m.api.put(`${V1}/me/preferences`).send({ ...basePrefs, advanced: { verifiedOnly: true } });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.code, 'BILLING_UPGRADE_REQUIRED');
    assert.equal(refused.body.error.details.feature, 'advancedFilters');
    const pref = await prisma.tbl_user_preference.findUnique({ where: { user_id: BigInt(m.userId) } });
    assert.equal(pref.verified_only, false, 'a refused request changes nothing');

    const off = (await m.api.put(`${V1}/me/preferences`).send({ ...basePrefs, advanced: { verifiedOnly: false, activeWithinDays: null, lifestyle: {} } }).expect(200)).body.data;
    assert.deepEqual(off.advanced, { verifiedOnly: false, activeWithinDays: null, lifestyle: {} });
  });

  it('validates lists, values and day choices', async () => {
    const m = await onboardedMember({ location: PORT_BLAIR });
    await premium(m);
    const code = async (advanced) => (await m.api.put(`${V1}/me/preferences`).send({ ...basePrefs, advanced })).body.error?.code;
    assert.equal(await code({ lifestyle: { religion: ['any'] } }), 'DISC_UNKNOWN_FILTER');
    assert.equal(await code({ lifestyle: { drinking: ['sometimes-maybe'] } }), 'DISC_UNKNOWN_FILTER_VALUE');
    assert.equal(await code({ activeWithinDays: 5 }), 'VALIDATION_FAILED');
    assert.equal(await code({ verifiedOnly: true, extra: 1 }), 'VALIDATION_FAILED');
  });

  it('narrows the feed for subscribers: lifestyle, verified only, recently active', async () => {
    const viewer = await onboardedMember({ location: LEH });
    const neverDrinks = await onboardedMember({ location: LEH });
    const drinksOften = await onboardedMember({ location: LEH });
    const hidesLifestyle = await onboardedMember({ location: LEH });
    const verified = await onboardedMember({ location: LEH });
    await neverDrinks.api.put(`${V1}/me/lookups`).send({ selections: { drinking: ['never'] } }).expect(200);
    await drinksOften.api.put(`${V1}/me/lookups`).send({ selections: { drinking: ['often'] } }).expect(200);
    await hidesLifestyle.api.put(`${V1}/me/lookups`).send({ selections: { drinking: ['never'] } }).expect(200);
    await hidesLifestyle.api.put(`${V1}/me/visibility`).send({ hiddenFields: ['lifestyle'] }).expect(200);
    await verified.api.put(`${V1}/me/lookups`).send({ selections: { drinking: ['rarely'] } }).expect(200);
    await prisma.tbl_user_master.update({ where: { user_id: BigInt(verified.userId) }, data: { photo_verified_at: new Date() } });

    const everyone = await feedIds(viewer);
    for (const m of [neverDrinks, drinksOften, hidesLifestyle, verified]) assert.ok(everyone.ids.has(m.userId), 'no filters: everyone nearby');
    assert.equal(everyone.filtersApplied, false);

    await premium(viewer);
    // The feed excludes profiles already shown only after an action, so each check sees the same pool.
    const saved = (
      await viewer.api.put(`${V1}/me/preferences`).send({ ...basePrefs, advanced: { lifestyle: { drinking: ['never', 'rarely'] } } }).expect(200)
    ).body.data.advanced;
    assert.deepEqual(saved, { verifiedOnly: false, activeWithinDays: null, lifestyle: { drinking: ['never', 'rarely'] } });

    const byLifestyle = await feedIds(viewer);
    assert.equal(byLifestyle.filtersApplied, true);
    assert.ok(byLifestyle.ids.has(neverDrinks.userId));
    assert.ok(byLifestyle.ids.has(verified.userId));
    assert.ok(!byLifestyle.ids.has(drinksOften.userId), 'other values are filtered out');
    assert.ok(!byLifestyle.ids.has(hidesLifestyle.userId), 'a hidden detail never matches a filter');

    await viewer.api.put(`${V1}/me/preferences`).send({ ...basePrefs, advanced: { verifiedOnly: true } }).expect(200);
    assert.deepEqual([...(await feedIds(viewer)).ids], [verified.userId]);

    await prisma.tbl_user_master.update({ where: { user_id: BigInt(drinksOften.userId) }, data: { last_active_at: new Date(Date.now() - 10 * 86_400_000) } });
    await viewer.api.put(`${V1}/me/preferences`).send({ ...basePrefs, advanced: { activeWithinDays: 7 } }).expect(200);
    const recent = await feedIds(viewer);
    assert.ok(!recent.ids.has(drinksOften.userId), 'inactive for 10 days');
    assert.ok(recent.ids.has(neverDrinks.userId));
  });

  it('older apps that don’t send filters keep them; a lapsed plan keeps them saved but stops applying them', async () => {
    const viewer = await onboardedMember({ location: GANGTOK });
    const other = await onboardedMember({ location: GANGTOK });
    await premium(viewer);
    await viewer.api.put(`${V1}/me/preferences`).send({ ...basePrefs, advanced: { verifiedOnly: true } }).expect(200);

    const untouched = (await viewer.api.put(`${V1}/me/preferences`).send({ ...basePrefs, distanceKm: 40 }).expect(200)).body.data;
    assert.equal(untouched.advanced.verifiedOnly, true);
    assert.equal((await viewer.api.get(`${V1}/me`).expect(200)).body.data.preferences.advanced.verifiedOnly, true);
    assert.ok(!(await feedIds(viewer)).ids.has(other.userId), 'not verified');

    await prisma.tbl_user_subscription.updateMany({ where: { user_id: BigInt(viewer.userId) }, data: { expires_at: new Date(Date.now() - 60_000) } });
    const lapsed = await feedIds(viewer);
    assert.equal(lapsed.filtersApplied, false);
    assert.ok(lapsed.ids.has(other.userId));
    assert.equal((await viewer.api.get(`${V1}/me/preferences`).expect(200)).body.data.advanced.verifiedOnly, true, 'still saved for renewal');
  });

  it('data export lists the filters', async () => {
    const m = await onboardedMember({ location: PORT_BLAIR });
    await premium(m);
    await m.api.put(`${V1}/me/preferences`).send({ ...basePrefs, advanced: { lifestyle: { smoking: ['never'] } } }).expect(200);
    const { collectPersonalData } = await import('../src/modules/account/account.service.js');
    const data = await collectPersonalData(BigInt(m.userId));
    assert.deepEqual(data.preferences.advancedFilters.lifestyle, [{ list: 'smoking', value: 'Never' }]);
  });
});
