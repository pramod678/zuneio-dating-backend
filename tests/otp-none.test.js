import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Env is read once at import, so choose the provider before loading the app.
const MASTER_CODE = '246810';
const masterPhone = '+919700000009';
process.env.OTP_PROVIDER = 'none';
process.env.MASTER_OTP_CODE = MASTER_CODE;
process.env.MASTER_OTP_IDENTIFIERS = masterPhone;

const { api, nextPhone } = await import('./helpers.js');

describe('OTP_PROVIDER=none', () => {
  it('refuses code sign-in', async () => {
    const res = await api().post('/api/v1/auth/otp/request').send({ channel: 'phone', identifier: nextPhone() });
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, 'AUTH_OTP_UNAVAILABLE');
  });

  it('still signs in master OTP accounts', async () => {
    await api().post('/api/v1/auth/otp/request').send({ channel: 'phone', identifier: masterPhone }).expect(200);
    await api().post('/api/v1/auth/otp/verify').send({ channel: 'phone', identifier: masterPhone, code: MASTER_CODE }).expect(200);
  });
});
