import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { adminAgent, app, onboardedMember, prisma } from './helpers.js';

const loc = { latitude: 11.0168, longitude: 76.9558 }; // Coimbatore

describe('Admin access control (SRS §2, §4)', () => {
  it('requires MFA before any console data is reachable', async () => {
    const role = await prisma.tbl_admin_role.findUnique({ where: { role_key: 'moderator' } });
    const bcrypt = (await import('bcryptjs')).default;
    await prisma.tbl_admin_user.create({
      data: { email: 'nomfa@staff.test', full_name: 'No MFA', password_hash: await bcrypt.hash('a-long-password', 4), role_id: role.role_id },
    });
    const agent = request.agent(app);
    await agent.post('/admin/v1/auth/login').set('x-requested-with', 'zuneio-admin').send({ email: 'nomfa@staff.test', password: 'a-long-password' }).expect(200);
    const r = await agent.get('/admin/v1/dashboard');
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'ADMIN_MFA_REQUIRED');
  });

  it('rejects state-changing requests without the CSRF header', async () => {
    const r = await request(app).post('/admin/v1/auth/login').send({ email: 'x@y.z', password: 'whatever' });
    assert.equal(r.body.error.code, 'CSRF_CHECK_FAILED');
  });

  it('QA §13.1 "Moderator permission": a support agent is forbidden and the attempt is audit-logged', async () => {
    const support = await adminAgent('support_agent');
    const r = await support.post('/admin/v1/moderation/cases/1/action').send({ decision: 'dismiss', reasonCode: 'no_violation' });
    assert.equal(r.status, 403);
    const logged = await prisma.tbl_audit_log.findFirst({
      where: { action: 'permission.denied', actor_id: BigInt(support.adminId) },
    });
    assert.ok(logged);
  });

  it('masks phone numbers unless the role has users.view_pii', async () => {
    const m = await onboardedMember({ location: loc });
    const mod = await adminAgent('moderator');
    const super_ = await adminAgent('super_admin');
    const masked = await mod.get(`/admin/v1/users/${m.userId}`).expect(200);
    const clear = await super_.get(`/admin/v1/users/${m.userId}`).expect(200);
    assert.notEqual(masked.body.data.phone, m.phone);
    assert.equal(clear.body.data.phone, m.phone);
  });
});

describe('Report → moderation → enforcement (Flow B, FR-SAFE-01..09)', () => {
  it('a report gets a reference and lands in the right priority queue; repeat reports merge', async () => {
    const reporter = await onboardedMember({ location: loc });
    const second = await onboardedMember({ location: loc });
    const subject = await onboardedMember({ location: loc });

    const r1 = await reporter.api.post('/api/v1/reports').send({ reportedUserId: subject.userId, contentType: 'profile', reasonCode: 'spam' }).expect(201);
    assert.match(r1.body.data.referenceCode, /^ZR-[A-Z2-9]{8}$/);
    const dup = await reporter.api.post('/api/v1/reports').send({ reportedUserId: subject.userId, contentType: 'profile', reasonCode: 'spam' }).expect(201);
    assert.equal(dup.body.data.referenceCode, r1.body.data.referenceCode);

    // A more serious report from someone else raises the case priority.
    await second.api.post('/api/v1/reports').send({ reportedUserId: subject.userId, contentType: 'profile', reasonCode: 'harassment' }).expect(201);
    const cases = await prisma.tbl_moderation_case.findMany({ where: { subject_user_id: BigInt(subject.userId) }, include: { reports: true } });
    assert.equal(cases.length, 1);
    assert.equal(cases[0].priority, 1);
    assert.equal(cases[0].reports.length, 2);

    const mod = await adminAgent('moderator');
    const queue = await mod.get('/admin/v1/moderation/cases').expect(200);
    assert.ok(queue.body.data.items.some((c) => c.caseId === cases[0].case_id.toString()));
  });

  it('a suspension blocks app use but leaves safety status reachable', async () => {
    const reporter = await onboardedMember({ location: loc });
    const subject = await onboardedMember({ location: loc });
    await reporter.api.post('/api/v1/reports').send({ reportedUserId: subject.userId, contentType: 'profile', reasonCode: 'harassment' }).expect(201);
    const kase = await prisma.tbl_moderation_case.findFirst({ where: { subject_user_id: BigInt(subject.userId) } });

    const mod = await adminAgent('moderator');
    await mod.post(`/admin/v1/moderation/cases/${kase.case_id}/assign`).send({}).expect(200);
    await mod.post(`/admin/v1/moderation/cases/${kase.case_id}/action`).send({ decision: 'suspension', reasonCode: 'harassment', durationHours: 48 }).expect(200);

    const blocked = await subject.api.get('/api/v1/discovery');
    assert.equal(blocked.body.error.code, 'ACCOUNT_SUSPENDED');
    const status = await subject.api.get('/api/v1/safety/status').expect(200);
    assert.equal(status.body.data.restriction, 'suspended');

    // Suspended members disappear from other people's feeds.
    const feed = await reporter.api.get('/api/v1/discovery').expect(200);
    assert.ok(!feed.body.data.items.some((p) => p.userId === subject.userId));

    const reviewed = await prisma.tbl_notification.findFirst({ where: { user_id: BigInt(reporter.userId), title: 'Report reviewed' } });
    assert.ok(reviewed);
  });

  it('permanent bans need a second reviewer (four-eyes) and then revoke all sessions', async () => {
    const subject = await onboardedMember({ location: loc });
    const mod = await adminAgent('moderator');
    const lead = await adminAgent('ts_lead');

    const req = await mod.post(`/admin/v1/users/${subject.userId}/enforcement`).send({ actionType: 'permanent_ban', reasonCode: 'scam' }).expect(201);
    assert.equal(req.body.data.approvalStatus, 'pending_approval');
    await subject.api.get('/api/v1/me').expect(200); // no effect until approved

    // Moderators cannot approve; a lead cannot approve their own request.
    assert.equal((await mod.post(`/admin/v1/enforcement/${req.body.data.actionId}/decision`).send({ approve: true })).status, 403);
    const own = await lead.post(`/admin/v1/users/${subject.userId}/enforcement`).send({ actionType: 'permanent_ban', reasonCode: 'scam' }).expect(201);
    const self = await lead.post(`/admin/v1/enforcement/${own.body.data.actionId}/decision`).send({ approve: true });
    assert.equal(self.body.error.code, 'ENFORCEMENT_SAME_REVIEWER');

    await lead.post(`/admin/v1/enforcement/${req.body.data.actionId}/decision`).send({ approve: true }).expect(200);
    assert.equal((await subject.api.get('/api/v1/me')).status, 401);
    const user = await prisma.tbl_user_master.findUnique({ where: { user_id: BigInt(subject.userId) } });
    assert.ok(user.banned_at);
  });

  it('photo approval makes a member discoverable', async () => {
    const m = await onboardedMember({ location: loc, approve: false });
    const mod = await adminAgent('moderator');
    const queue = await mod.get('/admin/v1/moderation/media').expect(200);
    const item = queue.body.data.items.find((x) => x.userId === m.userId);
    assert.ok(item);
    await mod.post(`/admin/v1/moderation/media/${item.mediaId}/decision`).send({ approve: true }).expect(200);
    const me = await m.api.get('/api/v1/me').expect(200);
    assert.equal(me.body.data.discoveryEligible, true);
  });

  it('the audit log hash chain verifies', async () => {
    const auditor = await adminAgent('super_admin');
    const r = await auditor.get('/admin/v1/audit-log/verify').expect(200);
    assert.equal(r.body.data.valid, true);
    assert.ok(r.body.data.checked > 5);
  });
});
