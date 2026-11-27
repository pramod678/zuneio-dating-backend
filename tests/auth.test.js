import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { api, nextPhone, prisma, registerMember } from './helpers.js';
import { consoleOtp } from '../src/providers/otp/consoleOtp.js';

describe('Registration & age assurance (FR-AUTH-01..05)', () => {
  it('QA §13.1 "Underage registration": no account is created and the identifier is blocked', async () => {
    const phone = nextPhone();
    const under18 = new Date();
    under18.setUTCFullYear(under18.getUTCFullYear() - 17);
    const r = await registerMember({ phone, dateOfBirth: under18.toISOString().slice(0, 10) });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'AUTH_UNDERAGE');
    assert.equal(await prisma.tbl_user_master.count({ where: { phone_e164: phone } }), 0);

    // Retrying with an adult DOB from the same identifier is still refused.
    const retry = await registerMember({ phone, dateOfBirth: '1990-01-01' });
    assert.equal(retry.status, 403);
    assert.equal(await prisma.tbl_user_master.count({ where: { phone_e164: phone } }), 0);
  });

  it('records terms, privacy and 18+ consent with versions', async () => {
    const r = await registerMember();
    assert.equal(r.status, 201);
    const user = await prisma.tbl_user_master.findUnique({ where: { phone_e164: r.phone }, include: { consents: true } });
    assert.deepEqual(user.consents.map((c) => c.purpose).sort(), ['age_18_plus', 'privacy', 'terms']);
    assert.equal(user.account_status, 'onboarding');
  });

  it('never stores the raw OTP and rejects a wrong code', async () => {
    const phone = nextPhone();
    await api().post('/api/v1/auth/otp/request').send({ channel: 'phone', identifier: phone }).expect(200);
    const code = consoleOtp.lastCodes.get(phone);
    const row = await prisma.tbl_otp_request.findFirst({ where: { identifier: phone } });
    assert.notEqual(row.code_hash, code);
    assert.ok(!row.code_hash.includes(code));

    const wrong = code === '000000' ? '111111' : '000000';
    const bad = await api().post('/api/v1/auth/otp/verify').send({ channel: 'phone', identifier: phone, code: wrong });
    assert.equal(bad.body.error.code, 'AUTH_OTP_INVALID');
  });

  it('enforces the OTP resend cooldown', async () => {
    const phone = nextPhone();
    await api().post('/api/v1/auth/otp/request').send({ channel: 'phone', identifier: phone }).expect(200);
    const again = await api().post('/api/v1/auth/otp/request').send({ channel: 'phone', identifier: phone });
    assert.equal(again.status, 429);
    assert.ok(Number(again.headers['retry-after']) > 0);
  });

  it('normalizes Indian numbers to E.164', async () => {
    const r = await api().post('/api/v1/auth/otp/request').send({ channel: 'phone', identifier: '98765 43210' });
    assert.equal(r.status, 200);
    assert.ok(consoleOtp.lastCodes.has('+919876543210'));
  });
});

describe('Sessions (FR-AUTH-06)', () => {
  it('rotates refresh tokens and revokes everything on reuse', async () => {
    const m = await registerMember();
    const r1 = await api().post('/api/v1/auth/token/refresh').send({ refreshToken: m.refreshToken }).expect(200);
    // Replaying the old token is treated as theft.
    const replay = await api().post('/api/v1/auth/token/refresh').send({ refreshToken: m.refreshToken });
    assert.equal(replay.status, 401);
    const r2 = await api().post('/api/v1/auth/token/refresh').send({ refreshToken: r1.body.data.refreshToken });
    assert.equal(r2.status, 401);
    await api(r1.body.data.accessToken).get('/api/v1/me').expect(401);
  });

  it('logout revokes the access token immediately', async () => {
    const m = await registerMember();
    await api(m.accessToken).get('/api/v1/me').expect(200);
    await api(m.accessToken).post('/api/v1/auth/logout').send().expect(200);
    const after = await api(m.accessToken).get('/api/v1/me');
    assert.equal(after.status, 401);
    assert.equal(after.body.error.code, 'AUTH_SESSION_REVOKED');
  });
});
