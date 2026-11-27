import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Env is read once at import, so set the master OTP before loading the app.
const MASTER_CODE = '246810';
const masterPhone = '+919700000001';
process.env.MASTER_OTP_CODE = MASTER_CODE;
process.env.MASTER_OTP_IDENTIFIERS = '+91 97000 00001, review@zuneio.local';

const { api, nextPhone } = await import('./helpers.js');
const { consoleOtp } = await import('../src/providers/otp/consoleOtp.js');

describe('Master OTP (MASTER_OTP_CODE / MASTER_OTP_IDENTIFIERS)', () => {
  it('signs in a listed identifier with the master code and sends nothing', async () => {
    await api().post('/api/v1/auth/otp/request').send({ channel: 'phone', identifier: masterPhone }).expect(200);
    assert.equal(consoleOtp.lastCodes.has(masterPhone), false);

    const verify = await api().post('/api/v1/auth/otp/verify').send({ channel: 'phone', identifier: masterPhone, code: MASTER_CODE });
    assert.equal(verify.status, 200, JSON.stringify(verify.body));
    assert.equal(verify.body.data.registrationRequired, true);
  });

  it('matches listed emails case-insensitively', async () => {
    await api().post('/api/v1/auth/otp/request').send({ channel: 'email', identifier: 'Review@Zuneio.local' }).expect(200);
    const verify = await api().post('/api/v1/auth/otp/verify').send({ channel: 'email', identifier: 'review@zuneio.local', code: MASTER_CODE });
    assert.equal(verify.status, 200, JSON.stringify(verify.body));
  });

  it('does not accept the master code for other identifiers', async () => {
    const phone = nextPhone();
    await api().post('/api/v1/auth/otp/request').send({ channel: 'phone', identifier: phone }).expect(200);
    const sent = consoleOtp.lastCodes.get(phone);
    assert.ok(sent);
    if (sent === MASTER_CODE) return; // 1-in-a-million random collision

    const verify = await api().post('/api/v1/auth/otp/verify').send({ channel: 'phone', identifier: phone, code: MASTER_CODE });
    assert.equal(verify.body.error.code, 'AUTH_OTP_INVALID');
  });
});
