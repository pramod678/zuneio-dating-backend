import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { adminAgent, api, onboardedMember, prisma } from './helpers.js';
import { invalidateSettings } from '../src/common/settings.js';
import { growthSweep, notifyCityOpened } from '../src/modules/growth/growth.service.js';

const SHILLONG = { latitude: 25.5788, longitude: 91.8933 };
const AIZAWL = { latitude: 23.7271, longitude: 92.7176 };
const GATE = 'growth.city_gating_enabled';

describe('City launch and invites (FR-GRO-01/02)', () => {
  let admin;
  let city;
  before(async () => {
    admin = await adminAgent('administrator');
    city = (await admin.post('/admin/v1/growth/cities').send({ name: 'Shillong', state: 'Meghalaya', ...SHILLONG, radiusKm: 25, launchThreshold: 3 }).expect(201)).body.data;
    await admin.put('/admin/v1/growth/gating').send({ enabled: true }).expect(200);
  });
  after(async () => {
    await prisma.tbl_app_setting.deleteMany({ where: { setting_key: GATE } });
    invalidateSettings();
  });

  it('members in a waiting city see their place and cannot be seen or like anyone', async () => {
    const a = await onboardedMember({ location: SHILLONG });
    const b = await onboardedMember({ location: SHILLONG });
    const feed = (await a.api.get('/api/v1/discovery').expect(200)).body.data;
    assert.equal(feed.state, 'waitlisted');
    assert.equal(feed.items.length, 0);
    assert.equal(feed.waitlist.city.name, 'Shillong');
    assert.equal(feed.waitlist.position, 1);
    const status = (await b.api.get('/api/v1/growth/status').expect(200)).body.data;
    assert.equal(status.position, 2);
    assert.equal(status.threshold, 3);
    const like = await a.api.post('/api/v1/discovery/action').send({ targetUserId: b.userId, action: 'like' });
    assert.equal(like.status, 403);
    assert.equal(like.body.error.code, 'GROWTH_WAITLISTED');

    const far = await onboardedMember({ location: AIZAWL });
    assert.equal((await far.api.get('/api/v1/discovery').expect(200)).body.data.state, 'not_covered');

    const cities = (await api().get('/api/v1/growth/cities').expect(200)).body.data;
    assert.ok(cities.some((c) => c.name === 'Shillong' && c.status === 'waitlist' && c.waiting === undefined));
  });

  it('an invite gives early access once, and a personal code has a fixed number of uses', async () => {
    const inviter = await onboardedMember({ location: SHILLONG });
    const invite = (await inviter.api.get('/api/v1/growth/invite').expect(200)).body.data;
    assert.match(invite.code, /^[2-9A-HJ-NP-Z]{8}$/);
    assert.equal(invite.usesLeft, 3);
    assert.equal((await inviter.api.post('/api/v1/growth/invites/redeem').send({ code: invite.code })).status, 400, 'not their own code');

    const guest = await onboardedMember({ location: SHILLONG });
    const wrong = await guest.api.post('/api/v1/growth/invites/redeem').send({ code: 'NOPE2345' });
    assert.equal(wrong.body.error.code, 'GROWTH_INVITE_INVALID');
    const status = (await guest.api.post('/api/v1/growth/invites/redeem').send({ code: invite.code.toLowerCase().replace(/(.{4})/, '$1-') }).expect(200)).body.data;
    assert.equal(status.allowed, true);
    assert.equal(status.earlyAccess, true);
    assert.ok(!['waitlisted', 'not_covered'].includes((await guest.api.get('/api/v1/discovery').expect(200)).body.data.state));
    const again = await guest.api.post('/api/v1/growth/invites/redeem').send({ code: invite.code });
    assert.equal(again.body.error.code, 'GROWTH_INVITE_ALREADY_REDEEMED');
    assert.equal((await inviter.api.get('/api/v1/growth/invite').expect(200)).body.data.usesLeft, 2);
    assert.ok(await prisma.tbl_notification.findFirst({ where: { user_id: BigInt(inviter.userId), deep_link: 'zuneio://invite' } }));

    // Early-access members only see others who are allowed in: the inviter is still waiting.
    const items = (await guest.api.get('/api/v1/discovery').expect(200)).body.data.items;
    assert.ok(!items.some((p) => p.userId === inviter.userId));
  });

  it('cohort codes can be limited in uses and switched off', async () => {
    const code = (await admin.post('/admin/v1/growth/codes').send({ code: 'beta-shl', label: 'Shillong beta', maxUses: 1, cityId: city.cityId }).expect(201)).body.data;
    assert.equal(code.code, 'BETASHL');
    const one = await onboardedMember({ location: SHILLONG });
    const two = await onboardedMember({ location: SHILLONG });
    const [r1, r2] = await Promise.all([one, two].map((m) => m.api.post('/api/v1/growth/invites/redeem').send({ code: 'BETASHL' })));
    assert.deepEqual([r1.status, r2.status].sort(), [200, 400], 'the last use is taken once');
    await admin.patch(`/admin/v1/growth/codes/${code.codeId}`).send({ active: false }).expect(200);
    const dup = await admin.post('/admin/v1/growth/codes').send({ code: 'BETASHL', label: 'again', maxUses: 5 });
    assert.equal(dup.status, 409);
    const mod = await adminAgent('moderator');
    assert.equal((await mod.get('/admin/v1/growth/overview')).status, 403);
  });

  it('opening a city lets its members in and tells each of them once', async () => {
    const waiting = await prisma.tbl_city_waitlist.count({ where: { city_id: BigInt(city.cityId) } });
    assert.ok(waiting >= 3);
    await prisma.tbl_city_master.update({ where: { city_id: BigInt(city.cityId) }, data: { auto_open: true } });
    assert.equal(await growthSweep(), 1);
    await notifyCityOpened(BigInt(city.cityId)); // inline jobs may already have sent these
    assert.equal(await notifyCityOpened(BigInt(city.cityId)), 0, 'idempotent');
    const notified = await prisma.tbl_city_waitlist.count({ where: { city_id: BigInt(city.cityId), notified_at: null } });
    assert.equal(notified, 0);

    const m = await onboardedMember({ location: SHILLONG });
    const feed = (await m.api.get('/api/v1/discovery').expect(200)).body.data;
    assert.notEqual(feed.state, 'waitlisted');
    const overview = (await admin.get('/admin/v1/growth/overview').expect(200)).body.data;
    const row = overview.cities.find((c) => c.cityId === city.cityId);
    assert.equal(row.status, 'open');
    assert.ok(row.members >= 4);
    assert.equal(overview.gatingEnabled, true);
    assert.equal((await admin.post(`/admin/v1/growth/cities/${city.cityId}/open`)).status, 409);
  });

  it('with gating off, nobody waits', async () => {
    await admin.put('/admin/v1/growth/gating').send({ enabled: false }).expect(200);
    const far = await onboardedMember({ location: AIZAWL });
    const feed = (await far.api.get('/api/v1/discovery').expect(200)).body.data;
    assert.ok(!['waitlisted', 'not_covered'].includes(feed.state));
    await admin.put('/admin/v1/growth/gating').send({ enabled: true }).expect(200);
  });
});
