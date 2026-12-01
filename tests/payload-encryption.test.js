import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { api, nextPhone } from './helpers.js';
import { env } from '../src/config/env.js';
import { decryptPayload, encryptPayload } from '../src/common/payloadCrypto.js';

const V1 = '/api/v1';

/** What the admin console does in the browser (WebCrypto AES-CBC), to prove both sides agree. */
async function webEncrypt(data) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.ENCRYPTION_KEY), { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const ct = await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, new TextEncoder().encode(JSON.stringify(data)));
  return `${Buffer.from(iv).toString('base64')}:${Buffer.from(ct).toString('base64')}`;
}
async function webDecrypt(payload) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.ENCRYPTION_KEY), { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']);
  const [iv, data] = payload.split(':');
  const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: Buffer.from(iv, 'base64') }, key, Buffer.from(data, 'base64'));
  return JSON.parse(new TextDecoder().decode(plain));
}

describe('Payload encryption (ENCRYPTION_ENABLED, X-Encrypted: 1)', () => {
  it('uses Musix’s format: random IV each time, AES-CBC, "iv:ciphertext" in base64', async () => {
    const a = encryptPayload('{"x":1}');
    assert.match(a, /^[A-Za-z0-9+/]{22}==:[A-Za-z0-9+/=]+$/);
    assert.notEqual(a, encryptPayload('{"x":1}'));
    assert.equal(decryptPayload(a), '{"x":1}');
    assert.deepEqual(await webDecrypt(encryptPayload(JSON.stringify({ hello: 'नमस्ते' }))), { hello: 'नमस्ते' });
    assert.equal(decryptPayload(await webEncrypt({ ok: true })), '{"ok":true}');
  });

  it('clients without the header keep plain JSON', async () => {
    const res = await api().get(`${V1}/config`).expect(200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.payload, undefined);
  });

  it('encrypted clients send and receive only ciphertext, errors included', async () => {
    const config = await api().get(`${V1}/config`).set('X-Encrypted', '1').expect(200);
    assert.deepEqual(Object.keys(config.body), ['payload']);
    assert.equal(config.headers['x-encrypted'], '1');
    assert.equal((await webDecrypt(config.body.payload)).success, true);

    const phone = nextPhone();
    const sent = await api().post(`${V1}/auth/otp/request`).set('X-Encrypted', '1').send({ payload: await webEncrypt({ channel: 'phone', identifier: phone }) }).expect(200);
    assert.equal((await webDecrypt(sent.body.payload)).success, true);

    const invalid = await api().post(`${V1}/auth/otp/request`).set('X-Encrypted', '1').send({ payload: await webEncrypt({ channel: 'pigeon' }) });
    assert.equal(invalid.status, 400);
    assert.equal((await webDecrypt(invalid.body.payload)).error.code, 'VALIDATION_FAILED');

    const garbage = await api().post(`${V1}/auth/otp/request`).set('X-Encrypted', '1').send({ payload: 'AAAA:BBBB' });
    assert.equal(garbage.status, 400);
    assert.equal((await webDecrypt(garbage.body.payload)).error.code, 'PAYLOAD_INVALID');
  });

  it('the API won’t start with encryption on and no valid key', () => {
    const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ENCRYPTION_|IV_LENGTH)/.test(k)));
    const run = (extra) => spawnSync(process.execPath, ['-e', "import('./src/config/env.js')"], { env: { ...base, ...extra }, encoding: 'utf8' });
    assert.match(run({ ENCRYPTION_ENABLED: 'true' }).stderr, /ENCRYPTION_KEY: required when ENCRYPTION_ENABLED=true/);
    assert.match(run({ ENCRYPTION_ENABLED: 'true', ENCRYPTION_KEY: 'too-short' }).stderr, /ENCRYPTION_KEY: must be 16, 24 or 32 characters/);
    assert.match(run({ ENCRYPTION_ENABLED: 'true', ENCRYPTION_KEY: '0123456789abcdef', IV_LENGTH: '12' }).stderr, /IV_LENGTH: must be 16/);
    assert.match(run({ NODE_ENV: 'production', ENCRYPTION_ENABLED: 'true', ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef' }).stderr, /replace the example key/);
  });
});
