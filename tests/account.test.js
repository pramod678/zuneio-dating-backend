import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { adminAgent, api, app, matchedPair, nextPhone, onboardedMember, prisma, redis, registerMember } from './helpers.js';
import { sha256 } from '../src/common/crypto.js';
import { consoleOtp } from '../src/providers/otp/consoleOtp.js';
import { sweepAccounts } from '../src/modules/account/account.service.js';

const A = '/api/v1/me/account';

/** Asks for a re-confirmation code (clearing the resend cool-down) and returns it. */
async function reauthCode(member) {
  await redis.del(`cd:otp:${sha256(member.phone)}`);
  const sent = (await member.api.post(`${A}/reauth`).send().expect(200)).body.data;
  assert.equal(sent.channel, 'phone');
  assert.ok(!sent.destination.includes(member.phone.slice(4, 9)), 'the destination is masked');
  return consoleOtp.lastCodes.get(member.phone);
}

/** Moves a pending deletion's grace period into the past. */
const makeDue = (userId) =>
  prisma.tbl_user_deletion_request.updateMany({ where: { user_id: BigInt(userId), status: 'pending' }, data: { due_at: new Date(Date.now() - 1000) } });

describe('Profile visibility (FR-PROF-08, FR-PROF-11)', () => {
  it('hidden fields disappear from the public profile; the preview lists them', async () => {
    const m = await onboardedMember();
    await m.api.patch('/api/v1/me/profile').send({ profession: 'Architect', pronouns: 'she/her' }).expect(200);
    await m.api.put('/api/v1/me/lookups').send({ selections: { drinking: ['socially'] } }).expect(200);

    const v = (await m.api.put('/api/v1/me/visibility').send({ hiddenFields: ['lifestyle', 'profession'] }).expect(200)).body.data;
    assert.deepEqual(v.hiddenFields, ['profession', 'lifestyle'], 'kept in a stable order');
    assert.equal(v.fields.find((f) => f.key === 'pronouns').hidden, false);

    const preview = (await m.api.get('/api/v1/me/preview').expect(200)).body.data;
    assert.equal(preview.profession, null);
    assert.deepEqual(preview.lifestyle, []);
    assert.equal(preview.pronouns, 'she/her');
    assert.deepEqual(preview.hiddenFields, ['profession', 'lifestyle']);
    assert.deepEqual((await m.api.get('/api/v1/me').expect(200)).body.data.hiddenFields, ['profession', 'lifestyle']);

    const bad = await m.api.put('/api/v1/me/visibility').send({ hiddenFields: ['age'] });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'PROF_UNKNOWN_FIELD');
  });
});

describe('Consent centre (FR-ACC-04)', () => {
  it('shows choices with history; withdrawing location deletes the stored area until it is shared again', async () => {
    const m = await onboardedMember();
    let centre = (await m.api.get(`${A}/consents`).expect(200)).body.data;
    const state = (p) => centre.optional.find((o) => o.purpose === p).granted;
    assert.equal(state('location'), true, 'sharing a location during onboarding granted it');
    assert.equal(state('personalization'), true);
    assert.equal(state('marketing'), false);
    assert.ok(centre.required.find((r) => r.purpose === 'terms').acceptedAt);

    centre = (await m.api.put(`${A}/consents`).send({ purpose: 'location', granted: false }).expect(200)).body.data;
    assert.equal(state('location'), false);
    assert.equal(centre.history[0].purpose, 'location');
    assert.equal(centre.history[0].granted, false);
    assert.equal(await prisma.tbl_user_location_cell.count({ where: { user_id: BigInt(m.userId) } }), 0);
    assert.equal((await m.api.get('/api/v1/discovery').expect(200)).body.data.state, 'no_location');

    await m.api.put('/api/v1/me/location').send({ latitude: 12.97, longitude: 77.59 }).expect(200);
    centre = (await m.api.get(`${A}/consents`).expect(200)).body.data;
    assert.equal(state('location'), true, 'sharing again records a new grant');

    const required = await m.api.put(`${A}/consents`).send({ purpose: 'terms', granted: false });
    assert.equal(required.status, 400);
  });

  it('without personalisation, Discover still works and gives no profile-based reasons', async () => {
    const viewer = await onboardedMember({ location: { latitude: 22.5726, longitude: 88.3639 } });
    await onboardedMember({ location: { latitude: 22.5726, longitude: 88.3639 } });
    await viewer.api.put(`${A}/consents`).send({ purpose: 'personalization', granted: false }).expect(200);
    const feed = (await viewer.api.get('/api/v1/discovery').expect(200)).body.data;
    assert.equal(feed.state, 'ok');
    for (const item of feed.items) for (const r of item.whyYouSeeThis) assert.ok(!r.startsWith('You both'), r);
  });
});

describe('Deactivation (FR-ACC-07)', () => {
  it('hides the account without deleting it; reactivating restores discovery', async () => {
    const m = await onboardedMember();
    const view = (await m.api.post(`${A}/deactivate`).send().expect(200)).body.data;
    assert.equal(view.status, 'deactivated');
    const blocked = await m.api.get('/api/v1/discovery');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error.code, 'ACCOUNT_DEACTIVATED');
    const row = await prisma.tbl_user_master.findUnique({ where: { user_id: BigInt(m.userId) } });
    assert.equal(row.discovery_eligible, false);
    assert.equal((await m.api.post(`${A}/deactivate`).send()).status, 409);

    await m.api.post(`${A}/reactivate`).send().expect(200);
    assert.equal((await prisma.tbl_user_master.findUnique({ where: { user_id: BigInt(m.userId) } })).discovery_eligible, true);
    await m.api.get('/api/v1/discovery').expect(200);
  });
});

describe('Account deletion with a grace period (FR-ACC-02)', () => {
  it('needs a code, signs out other devices, can be cancelled, and erases the account when due', async () => {
    const { a, b, conversationId } = await matchedPair();
    await a.api.post(`/api/v1/conversations/${conversationId}/messages`).send({ body: 'Hello from a soon-to-be-deleted account' }).expect(201);
    // A second device for member a.
    await redis.del(`cd:otp:${sha256(a.phone)}`);
    await api().post('/api/v1/auth/otp/request').send({ channel: 'phone', identifier: a.phone }).expect(200);
    const second = (await api().post('/api/v1/auth/otp/verify').send({ channel: 'phone', identifier: a.phone, code: consoleOtp.lastCodes.get(a.phone) }).expect(200)).body.data;

    const wrong = await a.api.post(`${A}/deletion`).send({ code: '000000' });
    assert.ok([400, 403].includes(wrong.status));
    assert.ok(['AUTH_OTP_INVALID', 'AUTH_OTP_EXPIRED'].includes(wrong.body.error.code));

    let code = await reauthCode(a);
    const scheduled = (await a.api.post(`${A}/deletion`).send({ code, reason: 'Met someone' }).expect(201)).body.data;
    assert.equal(scheduled.status, 'deletion_pending');
    assert.ok(new Date(scheduled.deletion.dueAt) > new Date(Date.now() + 13 * 86_400_000));
    assert.equal((await api(second.accessToken).get('/api/v1/me')).status, 401, 'the other device is signed out');
    const gated = await a.api.get('/api/v1/discovery');
    assert.equal(gated.body.error.code, 'ACCOUNT_DELETION_PENDING');
    assert.ok((await a.api.get('/api/v1/me').expect(200)).body.data.deletionDueAt);
    assert.equal((await a.api.post(`${A}/deletion`).send({ code })).status, 409);

    const cancelled = (await a.api.delete(`${A}/deletion`).expect(200)).body.data;
    assert.equal(cancelled.status, 'active');
    assert.equal(cancelled.deletion, null);
    await a.api.get('/api/v1/discovery').expect(200);

    code = await reauthCode(a);
    await a.api.post(`${A}/deletion`).send({ code }).expect(201);
    assert.equal((await sweepAccounts()).deleted, 0, 'nothing is erased before the due date');
    await makeDue(a.userId);
    assert.ok((await sweepAccounts()).deleted >= 1);

    const row = await prisma.tbl_user_master.findUnique({ where: { user_id: BigInt(a.userId) } });
    assert.equal(row.account_status, 'deleted');
    assert.equal(row.phone_e164, null);
    assert.equal(await prisma.tbl_user_profile.count({ where: { user_id: row.user_id } }), 0);
    assert.equal(await prisma.tbl_profile_media.count({ where: { user_id: row.user_id } }), 0);
    assert.equal(await prisma.tbl_message.count({ where: { sender_user_id: row.user_id } }), 0);
    assert.equal(await prisma.tbl_user_session.count({ where: { user_id: row.user_id } }), 0);
    const match = await prisma.tbl_match_master.findFirst({ where: { OR: [{ user_low_id: row.user_id }, { user_high_id: row.user_id }] } });
    assert.equal(match.status, 'unmatched');
    assert.equal((await b.api.get('/api/v1/matches').expect(200)).body.data.items.length, 0, 'the match is gone for the other member');
    assert.ok(await prisma.tbl_audit_log.findFirst({ where: { action: 'user.deleted', object_id: a.userId } }));
    assert.equal((await a.api.get('/api/v1/me')).status, 401);

    // The phone number is free again: signing in starts a new registration.
    await redis.del(`cd:otp:${sha256(a.phone)}`);
    await api().post('/api/v1/auth/otp/request').send({ channel: 'phone', identifier: a.phone }).expect(200);
    const again = (await api().post('/api/v1/auth/otp/verify').send({ channel: 'phone', identifier: a.phone, code: consoleOtp.lastCodes.get(a.phone) }).expect(200)).body.data;
    assert.equal(again.registrationRequired, true);
  });

  it('a legal hold pauses the deletion; staff cannot hold without the permission', async () => {
    const m = await onboardedMember();
    await m.api.post(`${A}/deletion`).send({ code: await reauthCode(m) }).expect(201);
    await makeDue(m.userId);
    const request = await prisma.tbl_user_deletion_request.findFirst({ where: { user_id: BigInt(m.userId), status: 'pending' } });

    const mod = await adminAgent('moderator');
    assert.equal((await mod.post(`/admin/v1/data-rights/deletions/${request.request_id}/hold`).send({ reason: 'Open police request' })).status, 403);
    const agent = await adminAgent('support_agent');
    const queue = (await agent.get('/admin/v1/data-rights/deletions').expect(200)).body.data.items;
    assert.ok(queue.some((r) => r.userId === m.userId));
    await agent.post(`/admin/v1/data-rights/deletions/${request.request_id}/hold`).send({ reason: 'Open law-enforcement request #42' }).expect(200);
    await sweepAccounts();
    assert.equal((await prisma.tbl_user_master.findUnique({ where: { user_id: BigInt(m.userId) } })).account_status, 'deletion_pending');
    const summary = (await agent.get('/admin/v1/data-rights/summary').expect(200)).body.data;
    assert.ok(summary.deletions.onHold >= 1);

    await agent.delete(`/admin/v1/data-rights/deletions/${request.request_id}/hold`).send({ reason: 'Request closed' }).expect(200);
    await sweepAccounts();
    assert.equal((await prisma.tbl_user_master.findUnique({ where: { user_id: BigInt(m.userId) } })).account_status, 'deleted');
    assert.ok(await prisma.tbl_audit_log.findFirst({ where: { action: 'data_rights.hold_placed', object_id: request.request_id.toString() } }));
  });

  it('a banned member who deletes their account cannot register again with the same phone', async () => {
    const m = await onboardedMember();
    await prisma.tbl_user_master.update({ where: { user_id: BigInt(m.userId) }, data: { banned_at: new Date() } });
    const code = await reauthCode(m);
    await m.api.post(`${A}/deletion`).send({ code }).expect(201);
    await makeDue(m.userId);
    await sweepAccounts();

    await redis.del(`cd:otp:${sha256(m.phone)}`);
    await api().post('/api/v1/auth/otp/request').send({ channel: 'phone', identifier: m.phone }).expect(200);
    const v = (await api().post('/api/v1/auth/otp/verify').send({ channel: 'phone', identifier: m.phone, code: consoleOtp.lastCodes.get(m.phone) }).expect(200)).body.data;
    const reg = await api().post('/api/v1/auth/register').send({ registrationToken: v.registrationToken, dateOfBirth: '1990-01-01', ageConfirmed: true, termsVersion: '2026-11-v1', privacyVersion: '2026-11-v1' });
    assert.equal(reg.status, 403);
    assert.equal(reg.body.error.code, 'AUTH_ACCOUNT_BANNED');
  });
});

describe('Data export (FR-ACC-03)', () => {
  it('builds a JSON copy with the member’s own data, behind a short-lived link, once a day', async () => {
    const { a, b, conversationId } = await matchedPair();
    await a.api.post(`/api/v1/conversations/${conversationId}/messages`).send({ body: 'Coffee on Saturday?' }).expect(201);
    await b.api.post(`/api/v1/conversations/${conversationId}/messages`).send({ body: 'A private reply' }).expect(201);

    const created = (await a.api.post(`${A}/exports`).send().expect(202)).body.data;
    const list = (await a.api.get(`${A}/exports`).expect(200)).body.data;
    assert.equal(list[0].exportId, created.exportId);
    assert.equal(list[0].status, 'ready', 'built inline in tests');
    assert.ok(list[0].expiresAt);

    const again = await a.api.post(`${A}/exports`).send();
    assert.equal(again.status, 429);
    assert.equal(again.body.error.code, 'ACCOUNT_EXPORT_LIMIT');
    assert.equal((await b.api.get(`${A}/exports/${created.exportId}/download`)).status, 404, 'only the owner can download');

    const link = (await a.api.get(`${A}/exports/${created.exportId}/download`).expect(200)).body.data;
    assert.ok(link.expiresInSeconds <= 900);
    const file = await request(app).get(new URL(link.url).pathname).expect(200);
    assert.match(file.headers['content-type'], /application\/json/);
    assert.match(file.headers['content-disposition'], /attachment/);
    const data = JSON.parse(file.text);
    assert.equal(data.format, 'zuneio-personal-data');
    assert.equal(data.account.memberId, a.userId);
    assert.equal(data.profile.displayName, 'Test');
    assert.deepEqual(data.messagesSent.map((m) => m.text), ['Coffee on Saturday?']);
    assert.ok(!file.text.includes('A private reply'), 'the other member’s messages are not included');
    assert.equal(data.matches[0].memberId, b.userId);

    await prisma.tbl_data_export.update({ where: { export_id: BigInt(created.exportId) }, data: { expires_at: new Date(Date.now() - 1000) } });
    assert.equal((await sweepAccounts()).exportsExpired, 1);
    const expired = await a.api.get(`${A}/exports/${created.exportId}/download`);
    assert.equal(expired.status, 409);
  });
});

describe('Phone and email changes (FR-ACC-01)', () => {
  it('adds an email after a code to it; a taken one is refused only after the code', async () => {
    const m = await registerMember();
    const me = api(m.accessToken);
    const email = `member.${Date.now()}@account-test.invalid`;
    await me.post(`${A}/identifiers/code`).send({ channel: 'email', identifier: email }).expect(200);
    await me.post(`${A}/identifiers`).send({ channel: 'email', identifier: email, code: consoleOtp.lastCodes.get(email) }).expect(200);
    assert.equal((await me.get(A).expect(200)).body.data.email, email);
    assert.ok(await prisma.tbl_audit_log.findFirst({ where: { action: 'user.identifier_changed' } }));

    const other = await registerMember();
    const o = api(other.accessToken);
    await redis.del(`cd:otp:${sha256(email)}`);
    await o.post(`${A}/identifiers/code`).send({ channel: 'email', identifier: email.toUpperCase() }).expect(200);
    const taken = await o.post(`${A}/identifiers`).send({ channel: 'email', identifier: email, code: consoleOtp.lastCodes.get(email) });
    assert.equal(taken.status, 409);
    assert.equal(taken.body.error.code, 'ACCOUNT_IDENTIFIER_IN_USE');

    const phone = nextPhone();
    await o.post(`${A}/identifiers/code`).send({ channel: 'phone', identifier: phone }).expect(200);
    const wrong = await o.post(`${A}/identifiers`).send({ channel: 'phone', identifier: phone, code: '000000' });
    assert.equal(wrong.status, 400);
  });
});
