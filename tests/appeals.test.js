import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { adminAgent, onboardedMember, prisma } from './helpers.js';
import { addBusinessDays } from '../src/modules/appeals/appeals.service.js';

const enforce = (staff, member, body) => staff.post(`/admin/v1/users/${member.userId}/enforcement`).send({ reasonCode: 'harassment', ...body });
const appeal = (member, actionId) =>
  member.api.post('/api/v1/moderation/appeals').send({ actionId, statement: 'I believe this was a misunderstanding, please review it.' });

describe('Appeals (FR-SAFE-08)', () => {
  it('a suspended member appeals; the original decision-maker cannot decide it; another reviewer overturns it', async () => {
    const member = await onboardedMember();
    const lead = await adminAgent('ts_lead');
    const action = (await enforce(lead, member, { actionType: 'suspension', durationHours: 72 }).expect(201)).body.data;

    const status = (await member.api.get('/api/v1/safety/status').expect(200)).body.data;
    assert.equal(status.restriction, 'suspended');
    assert.equal(status.actions.find((a) => a.id === action.actionId).appealable, true);

    const submitted = (await appeal(member, action.actionId).expect(201)).body.data;
    assert.match(submitted.referenceCode, /^ZA-/);
    assert.equal((await appeal(member, action.actionId)).body.error.code, 'APPEAL_EXISTS');

    const own = (await lead.get('/admin/v1/appeals').expect(200)).body.data.items.find((a) => a.appealId === submitted.appealId);
    assert.equal(own.canDecide, false);
    const conflicted = await lead.post(`/admin/v1/appeals/${submitted.appealId}/decision`).send({ decision: 'overturn', notes: 'Looks fine to me' });
    assert.equal(conflicted.body.error.code, 'APPEAL_REVIEWER_CONFLICT');

    const reviewer = await adminAgent('ts_lead');
    await reviewer.post(`/admin/v1/appeals/${submitted.appealId}/decision`).send({ decision: 'overturn', notes: 'Context shows mutual banter' }).expect(200);

    const after = (await member.api.get('/api/v1/safety/status').expect(200)).body.data;
    assert.equal(after.restriction, null);
    assert.ok((await prisma.tbl_enforcement_action.findUnique({ where: { action_id: BigInt(action.actionId) } })).revoked_at);
    assert.equal((await member.api.get(`/api/v1/moderation/appeals/${submitted.appealId}`).expect(200)).body.data.status, 'overturned');
    assert.ok(await prisma.tbl_notification.findFirst({ where: { user_id: BigInt(member.userId), title: 'Appeal decision' } }));
    assert.ok(await prisma.tbl_audit_log.findFirst({ where: { action: 'appeal.overturned', object_id: submitted.appealId } }));
  });

  it('overturning a content removal restores the removed photo', async () => {
    const member = await onboardedMember();
    const lead = await adminAgent('ts_lead');
    const action = (await enforce(lead, member, { actionType: 'content_removal', mediaIds: [member.photo.mediaId] }).expect(201)).body.data;
    const media = () => prisma.tbl_profile_media.findUnique({ where: { media_id: BigInt(member.photo.mediaId) } });
    assert.equal((await media()).moderation_status, 'rejected');
    const submitted = (await appeal(member, action.actionId).expect(201)).body.data;
    await (await adminAgent('administrator')).post(`/admin/v1/appeals/${submitted.appealId}/decision`).send({ decision: 'overturn', notes: 'Photo is within guidelines' }).expect(200);
    assert.equal((await media()).moderation_status, 'approved');
  });

  it('upholding keeps the decision; warnings cannot be appealed; moderators cannot review appeals', async () => {
    const member = await onboardedMember();
    const lead = await adminAgent('ts_lead');
    const warning = (await enforce(lead, member, { actionType: 'warning' }).expect(201)).body.data;
    assert.equal((await appeal(member, warning.actionId)).body.error.code, 'APPEAL_NOT_ELIGIBLE');

    const restriction = (await enforce(lead, member, { actionType: 'temporary_restriction', durationHours: 24 }).expect(201)).body.data;
    const submitted = (await appeal(member, restriction.actionId).expect(201)).body.data;
    assert.equal((await (await adminAgent('moderator')).get('/admin/v1/appeals')).status, 403);
    await (await adminAgent('ts_lead')).post(`/admin/v1/appeals/${submitted.appealId}/decision`).send({ decision: 'uphold', notes: 'Clear guideline breach' }).expect(200);
    assert.equal((await member.api.get('/api/v1/safety/status')).body.data.restriction, 'restricted');
  });

  it('counts the 3-business-day target in working days', () => {
    // Friday 27 Nov 2026 + 3 business days = Wednesday 2 Dec 2026.
    assert.equal(addBusinessDays(new Date('2026-11-27T10:00:00Z'), 3).toISOString().slice(0, 10), '2026-12-02');
  });
});
