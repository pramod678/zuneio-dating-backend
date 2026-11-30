import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { api, prisma } from './helpers.js';
import { env } from '../src/config/env.js';
import { setProviderKeysForTest } from '../src/modules/auth/auth.social.js';

// Google / Apple ID tokens signed with a local key the verifier is told to trust (no network).
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const kid = 'test-key';
const GOOGLE_AUD = 'test-web-client.apps.googleusercontent.com';
let saved;

before(() => {
  saved = { google: env.GOOGLE_CLIENT_IDS, apple: env.APPLE_CLIENT_IDS };
  env.GOOGLE_CLIENT_IDS = GOOGLE_AUD;
  env.APPLE_CLIENT_IDS = 'com.zuneio.zuneio';
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  setProviderKeysForTest('google', [jwk]);
  setProviderKeysForTest('apple', [jwk]);
});
after(() => {
  env.GOOGLE_CLIENT_IDS = saved.google;
  env.APPLE_CLIENT_IDS = saved.apple;
  setProviderKeysForTest(null);
});

let seq = 0;
const nextEmail = () => `social${process.pid}-${seq++}@Example.com`;

const googleToken = (claims = {}, key = privateKey) =>
  jwt.sign({ email_verified: true, ...claims }, key, {
    algorithm: 'RS256',
    keyid: kid,
    issuer: 'https://accounts.google.com',
    audience: GOOGLE_AUD,
    expiresIn: 300,
  });

const social = (provider, credential) => api().post('/api/v1/auth/social').send({ provider, credential, device: { platform: 'android' } });

describe('Google / Apple sign-in', () => {
  it('a new Google email goes to registration, then signs straight in', async () => {
    const email = nextEmail();
    const first = await social('google', googleToken({ email }));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.data.registrationRequired, true);

    const reg = await api()
      .post('/api/v1/auth/register')
      .send({
        registrationToken: first.body.data.registrationToken,
        dateOfBirth: '1992-04-01',
        ageConfirmed: true,
        termsVersion: env.TERMS_VERSION,
        privacyVersion: env.PRIVACY_VERSION,
      });
    assert.equal(reg.status, 201);
    assert.ok(await prisma.tbl_user_master.findUnique({ where: { email: email.toLowerCase() } }));

    const again = await social('google', googleToken({ email }));
    assert.equal(again.body.data.registrationRequired, false);
    assert.ok(again.body.data.accessToken);
  });

  it('accepts an Apple identity token for the app bundle ID', async () => {
    const token = jwt.sign({ email: nextEmail(), email_verified: 'true' }, privateKey, {
      algorithm: 'RS256',
      keyid: kid,
      issuer: 'https://appleid.apple.com',
      audience: 'com.zuneio.zuneio',
      expiresIn: 300,
    });
    const r = await social('apple', token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.registrationRequired, true);
  });

  it('rejects forged, wrong-audience and unverified tokens', async () => {
    const forged = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    assert.equal((await social('google', googleToken({ email: nextEmail() }, forged))).body.error.code, 'AUTH_PROVIDER_INVALID');

    const otherApp = jwt.sign({ email: nextEmail(), email_verified: true }, privateKey, {
      algorithm: 'RS256',
      keyid: kid,
      issuer: 'https://accounts.google.com',
      audience: 'someone-else.apps.googleusercontent.com',
    });
    assert.equal((await social('google', otherApp)).body.error.code, 'AUTH_PROVIDER_INVALID');

    const unverified = await social('google', googleToken({ email: nextEmail(), email_verified: false }));
    assert.equal(unverified.body.error.code, 'AUTH_PROVIDER_EMAIL_UNVERIFIED');
  });

  it('reports Google sign-in as off when no client ID is configured', async () => {
    env.GOOGLE_CLIENT_IDS = '';
    try {
      const r = await social('google', googleToken({ email: nextEmail() }));
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, 'AUTH_PROVIDER_DISABLED');
    } finally {
      env.GOOGLE_CLIENT_IDS = GOOGLE_AUD;
    }
  });
});
