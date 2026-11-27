import http from 'node:http';
import { after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import sharp from 'sharp';
import bcrypt from 'bcryptjs';
import { authenticator } from 'otplib';
import { createApp } from '../src/app.js';
import { sha256 } from '../src/common/crypto.js';
import { env } from '../src/config/env.js';
import { prisma } from '../src/common/prisma.js';
import { redis } from '../src/common/redis.js';
import { consoleOtp } from '../src/providers/otp/consoleOtp.js';
import { attachRealtime, closeRealtime } from '../src/realtime/socket.js';

// One server per test process, bound to 127.0.0.1. supertest's default (a fresh server per request
// on "::") can share a port with another local program listening on 127.0.0.1 only; macOS allows
// both binds and the request then reaches that program, giving random 403/404 failures.
export const app = http.createServer(createApp());
attachRealtime(app);
await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
export const baseUrl = `http://127.0.0.1:${app.address().port}`;
export { prisma, redis };

after(async () => {
  await closeRealtime();
  app.closeAllConnections();
  await new Promise((resolve) => app.close(resolve));
  await prisma.$disconnect();
  redis.disconnect();
});

let phoneSeq = 0;
const runTag = String(process.pid).slice(-3).padStart(3, '0');
export const nextPhone = () => `+9198${runTag}${String(phoneSeq++).padStart(5, '0')}`;

const BENGALURU = { latitude: 12.9716, longitude: 77.5946 };

export function api(token) {
  const wrap = (method) => (url) => {
    const r = request(app)[method](url);
    return token ? r.set('Authorization', `Bearer ${token}`) : r;
  };
  return { get: wrap('get'), post: wrap('post'), put: wrap('put'), patch: wrap('patch'), delete: wrap('delete') };
}

/** OTP sign-in → registration. Returns tokens. */
export async function registerMember({ phone = nextPhone(), dateOfBirth = '1995-06-15' } = {}) {
  await redis.del(`cd:otp:${sha256(phone)}`);
  const req1 = await api().post('/api/v1/auth/otp/request').send({ channel: 'phone', identifier: phone });
  assert.equal(req1.status, 200, JSON.stringify(req1.body));
  const code = consoleOtp.lastCodes.get(phone);
  const verify = await api().post('/api/v1/auth/otp/verify').send({ channel: 'phone', identifier: phone, code });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  if (!verify.body.data.registrationRequired) return { phone, ...verify.body.data };
  const reg = await api().post('/api/v1/auth/register').send({
    registrationToken: verify.body.data.registrationToken,
    dateOfBirth,
    ageConfirmed: true,
    termsVersion: env.TERMS_VERSION,
    privacyVersion: env.PRIVACY_VERSION,
  });
  return { phone, status: reg.status, body: reg.body, ...(reg.body.data ?? {}) };
}

export async function testJpeg({ width = 600, height = 800, exif } = {}) {
  let img = sharp({ create: { width, height, channels: 3, background: { r: 120, g: 60, b: 160 } } }).jpeg();
  if (exif) img = img.withExif(exif);
  return img.toBuffer();
}

/** Upload a photo through the signed-URL flow; returns the media view. */
export async function uploadPhoto(token, buffer) {
  const buf = buffer ?? (await testJpeg());
  const start = await api(token).post('/api/v1/me/media/upload-url').send({ mimeType: 'image/jpeg', sizeBytes: buf.length });
  assert.equal(start.status, 201, JSON.stringify(start.body));
  const path = new URL(start.body.data.upload.url).pathname;
  const put = await request(app).put(path).set('Content-Type', 'image/jpeg').send(buf);
  assert.equal(put.status, 200);
  const done = await api(token).post(`/api/v1/me/media/${start.body.data.mediaId}/complete`).send();
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return { mediaId: start.body.data.mediaId, ...done.body.data };
}

/** A fully onboarded, discoverable member. `approve` simulates the moderator decision. */
export async function onboardedMember({ gender = 'woman', genderPreferences = [], intent = 'dating', location = BENGALURU, approve = true } = {}) {
  const m = await registerMember();
  const a = api(m.accessToken);
  const interests = (await a.get('/api/v1/interests')).body.data;
  await a.patch('/api/v1/me/profile').send({ displayName: 'Test', gender, bio: 'Synthetic test member' }).expect(200);
  await a.put('/api/v1/me/preferences').send({ intent, ageMin: 18, ageMax: 60, distanceKm: 50, genderPreferences, intentPreferences: [] }).expect(200);
  await a.put('/api/v1/me/interests').send({ interestIds: interests.slice(0, 3).map((i) => i.id) }).expect(200);
  await a.put('/api/v1/me/location').send(location).expect(200);
  const photo = await uploadPhoto(m.accessToken);
  await a.post('/api/v1/me/onboarding/complete').send().expect(200);
  if (approve) {
    await prisma.tbl_profile_media.update({ where: { media_id: BigInt(photo.mediaId) }, data: { moderation_status: 'approved' } });
    const { recomputeEligibility } = await import('../src/modules/profiles/profile.helpers.js');
    await recomputeEligibility(BigInt(m.accessToken ? (await a.get('/api/v1/me')).body.data.userId : 0));
  }
  const me = (await a.get('/api/v1/me')).body.data;
  return { ...m, userId: me.userId, api: a, photo };
}

let adminSeq = 0;
/** Creates a staff account with the given role, signs in and completes MFA. Returns a cookie-bound agent. */
export async function adminAgent(roleKey) {
  const role = await prisma.tbl_admin_role.findUnique({ where: { role_key: roleKey } });
  const email = `${roleKey}.${runTag}.${adminSeq++}@staff.test`;
  const password = 'correct-horse-battery-staple';
  const admin = await prisma.tbl_admin_user.create({
    data: { email, full_name: `Test ${roleKey}`, password_hash: await bcrypt.hash(password, 4), role_id: role.role_id },
  });
  const agent = request.agent(app);
  const H = { 'x-requested-with': 'zuneio-admin' };
  await agent.post('/admin/v1/auth/login').set(H).send({ email, password }).expect(200);
  const setup = await agent.post('/admin/v1/auth/mfa/setup').set(H).send().expect(200);
  await agent.post('/admin/v1/auth/mfa/enable').set(H).send({ code: authenticator.generate(setup.body.data.secret) }).expect(200);
  return {
    adminId: admin.admin_id.toString(),
    get: (url) => agent.get(url),
    post: (url) => agent.post(url).set(H),
    put: (url) => agent.put(url).set(H),
    patch: (url) => agent.patch(url).set(H),
    delete: (url) => agent.delete(url).set(H),
  };
}

/** Two onboarded members who liked each other; returns both plus the match and conversation IDs. */
export async function matchedPair() {
  const a = await onboardedMember();
  const b = await onboardedMember();
  await a.api.post('/api/v1/discovery/action').send({ targetUserId: b.userId, action: 'like' }).expect(200);
  const r = await b.api.post('/api/v1/discovery/action').send({ targetUserId: a.userId, action: 'like' }).expect(200);
  assert.equal(r.body.data.matched, true, JSON.stringify(r.body));
  return { a, b, matchId: r.body.data.match.matchId, conversationId: r.body.data.match.conversationId };
}

/** Polls until `check` returns a truthy value (background work such as inline jobs and acks). */
export async function waitFor(check, { timeoutMs = 3000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor: condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
