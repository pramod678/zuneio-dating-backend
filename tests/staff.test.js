import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { authenticator } from 'otplib';
import { adminAgent, app, prisma } from './helpers.js';

const H = { 'x-requested-with': 'zuneio-admin' };
let seq = 0;
const email = () => `staff.${process.pid}.${seq++}@staff.test`;

/** Signs in with a password and completes MFA enrolment or verification. */
async function signIn(address, password, secret) {
  const agent = request.agent(app);
  const login = await agent.post('/admin/v1/auth/login').set(H).send({ email: address, password });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  if (login.body.data.next === 'mfa_setup') {
    secret = (await agent.post('/admin/v1/auth/mfa/setup').set(H).send().expect(200)).body.data.secret;
    await agent.post('/admin/v1/auth/mfa/enable').set(H).send({ code: authenticator.generate(secret) }).expect(200);
  } else {
    // Wait for the next time step so the code is not a replay of the enrolment code.
    await new Promise((r) => setTimeout(r, (30 - (Math.floor(Date.now() / 1000) % 30)) * 1000 + 50));
    await agent.post('/admin/v1/auth/mfa/verify').set(H).send({ code: authenticator.generate(secret) }).expect(200);
  }
  return { agent, secret, next: login.body.data.next, post: (url) => agent.post(url).set(H) };
}

async function createStaff(superAdmin, roleKey = 'moderator') {
  const address = email();
  const r = await superAdmin.post('/admin/v1/staff').send({ email: address, fullName: 'New Colleague', roleKey }).expect(201);
  return { email: address, adminId: r.body.data.staff.adminId, temporaryPassword: r.body.data.temporaryPassword };
}

describe('Staff management (SRS §4)', () => {
  it('a new account must enrol MFA and replace its one-time password before any console access', async () => {
    const owner = await adminAgent('super_admin');
    const staff = await createStaff(owner);
    const s = await signIn(staff.email, staff.temporaryPassword);
    assert.equal((await s.agent.get('/admin/v1/dashboard')).body.error.code, 'ADMIN_PASSWORD_CHANGE_REQUIRED');
    assert.equal((await s.agent.get('/admin/v1/auth/me').expect(200)).body.data.mustChangePassword, true);

    const weak = await s.post('/admin/v1/auth/password').send({ currentPassword: staff.temporaryPassword, newPassword: 'password12345' });
    assert.equal(weak.body.error.code, 'ADMIN_WEAK_PASSWORD');
    const wrong = await s.post('/admin/v1/auth/password').send({ currentPassword: 'not-it', newPassword: 'violet-river-lantern-42' });
    assert.equal(wrong.body.error.code, 'ADMIN_CURRENT_PASSWORD_INVALID');
    await s.post('/admin/v1/auth/password').send({ currentPassword: staff.temporaryPassword, newPassword: 'violet-river-lantern-42' }).expect(200);
    await s.agent.get('/admin/v1/dashboard').expect(200);
  });

  it('privileged roles need a role change approved by a second administrator', async () => {
    const first = await adminAgent('super_admin');
    const second = await adminAgent('super_admin');
    assert.equal((await first.post('/admin/v1/staff').send({ email: email(), fullName: 'Shortcut', roleKey: 'super_admin' })).body.error.code, 'STAFF_ROLE_NEEDS_APPROVAL');

    const staff = await createStaff(first);
    const request1 = (await first.post(`/admin/v1/staff/${staff.adminId}/role-change`).send({ roleKey: 'ts_lead', reason: 'Promoted to T&S lead' }).expect(201)).body.data;
    assert.equal(request1.canApprove, false);
    const self = await first.post(`/admin/v1/staff/role-changes/${request1.requestId}/decision`).send({ approve: true });
    assert.equal(self.body.error.code, 'STAFF_FOUR_EYES');
    assert.equal((await first.post(`/admin/v1/staff/${staff.adminId}/role-change`).send({ roleKey: 'support_agent', reason: 'Second try' })).body.error.code, 'STAFF_ROLE_CHANGE_PENDING');

    await second.post(`/admin/v1/staff/role-changes/${request1.requestId}/decision`).send({ approve: true }).expect(200);
    const row = await prisma.tbl_admin_user.findUnique({ where: { admin_id: BigInt(staff.adminId) }, include: { role: true } });
    assert.equal(row.role.role_key, 'ts_lead');
    assert.ok(await prisma.tbl_audit_log.findFirst({ where: { action: 'staff.role_change_approved', object_id: staff.adminId } }));
  });

  it('deactivation ends sessions at once; MFA reset forces re-enrolment; self-actions are refused', async () => {
    const owner = await adminAgent('super_admin');
    const staff = await createStaff(owner);
    const s = await signIn(staff.email, staff.temporaryPassword);
    await s.post('/admin/v1/auth/password').send({ currentPassword: staff.temporaryPassword, newPassword: 'amber-forest-compass-17' }).expect(200);

    await owner.post(`/admin/v1/staff/${staff.adminId}/reset-mfa`).send({ reason: 'Lost phone' }).expect(200);
    assert.equal((await s.agent.get('/admin/v1/auth/me')).status, 401);
    const again = await signIn(staff.email, 'amber-forest-compass-17');
    assert.equal(again.next, 'mfa_setup');

    await owner.post(`/admin/v1/staff/${staff.adminId}/deactivate`).send({ reason: 'Left the company' }).expect(200);
    assert.equal((await again.agent.get('/admin/v1/auth/me')).status, 401);
    const login = await request(app).post('/admin/v1/auth/login').set(H).send({ email: staff.email, password: 'amber-forest-compass-17' });
    assert.equal(login.status, 401);

    const me = (await owner.get('/admin/v1/staff').expect(200)).body.data.items.find((i) => i.isMe);
    assert.equal((await owner.post(`/admin/v1/staff/${me.adminId}/deactivate`).send({ reason: 'Testing self' })).body.error.code, 'STAFF_SELF_ACTION');
  });

  it('only staff managers can list or change staff', async () => {
    const admin = await adminAgent('administrator');
    assert.equal((await admin.get('/admin/v1/staff')).status, 403);
    assert.equal((await admin.post('/admin/v1/staff').send({ email: email(), fullName: 'Nope', roleKey: 'moderator' })).status, 403);
    assert.equal((await admin.patch(`/admin/v1/staff/${admin.adminId}`).send({ fullName: 'Nope', reason: 'Not allowed here' })).status, 403);
  });

  it('a colleague’s name and email can be corrected with a reason, never your own; emails stay unique', async () => {
    const owner = await adminAgent('super_admin');
    const staff = await createStaff(owner);
    const other = await createStaff(owner);
    const url = `/admin/v1/staff/${staff.adminId}`;

    assert.equal((await owner.patch(url).send({ fullName: 'Asha Rao' })).body.error.code, 'VALIDATION_FAILED');
    const newEmail = email();
    const r = await owner.patch(url).send({ fullName: 'Asha Rao', email: newEmail.toUpperCase(), reason: 'Typo when the account was created' }).expect(200);
    assert.equal(r.body.data.staff.fullName, 'Asha Rao');
    assert.equal(r.body.data.staff.email, newEmail);
    const entry = await prisma.tbl_audit_log.findFirst({ where: { action: 'staff.updated', object_id: staff.adminId } });
    assert.deepEqual(entry.metadata, { fields: ['full_name', 'email'] });

    assert.equal((await owner.patch(url).send({ email: other.email, reason: 'Duplicate address' })).body.error.code, 'STAFF_EMAIL_EXISTS');
    assert.equal((await owner.patch(url).send({ fullName: 'Asha Rao', reason: 'Same name again' })).body.error.code, 'STAFF_UNCHANGED');
    assert.equal((await owner.patch(`/admin/v1/staff/${owner.adminId}`).send({ fullName: 'Renamed Me', reason: 'Testing self' })).body.error.code, 'STAFF_SELF_ACTION');
  });
});
