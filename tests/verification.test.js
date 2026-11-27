import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { adminAgent, api, app, onboardedMember, prisma, registerMember, testJpeg } from './helpers.js';
import { storage } from '../src/providers/index.js';
import { verificationSweep } from '../src/modules/verification/verification.service.js';

const V = '/api/v1/me/verification';

async function sendSelfie(m, buf) {
  const selfie = buf ?? (await testJpeg({ width: 640, height: 800 }));
  const start = (await m.api.post(V).send({ mimeType: 'image/jpeg', sizeBytes: selfie.length }).expect(201)).body.data;
  await request(app).put(new URL(start.upload.url).pathname).set('Content-Type', 'image/jpeg').send(selfie).expect(200);
  return start;
}

describe('Photo verification (FR-PROF-09)', () => {
  it('a selfie in the requested pose is reviewed, the badge shows and the selfie is deleted', async () => {
    const m = await onboardedMember();
    const before = (await m.api.get(V).expect(200)).body.data;
    assert.equal(before.verified, false);
    assert.equal(before.canStart, true);

    const start = await sendSelfie(m);
    assert.ok(start.pose.instruction);
    assert.ok(new Date(start.challengeExpiresAt) > new Date());
    const submitted = (await m.api.post(`${V}/${start.verificationId}/submit`).send().expect(200)).body.data;
    assert.equal(submitted.status, 'pending');
    assert.equal(submitted.canStart, false);
    assert.equal((await m.api.post(V).send({ mimeType: 'image/jpeg', sizeBytes: 1000 })).body.error.code, 'VERIFY_IN_REVIEW');

    // Support agents can't see selfies; moderators can.
    assert.equal((await (await adminAgent('support_agent')).get('/admin/v1/verification/cases')).status, 403);
    const mod = await adminAgent('moderator');
    const queue = (await mod.get('/admin/v1/verification/cases').expect(200)).body.data;
    assert.ok(queue.items.some((c) => c.verificationId === start.verificationId));
    const detail = (await mod.get(`/admin/v1/verification/cases/${start.verificationId}`).expect(200)).body.data;
    assert.ok(detail.selfieUrl);
    assert.equal(detail.photos.length, 1);
    assert.equal(detail.pose.code, start.pose.code);
    const row = await prisma.tbl_user_verification.findUnique({ where: { verification_id: BigInt(start.verificationId) } });
    const selfie = await storage.read(row.selfie_key);
    assert.ok(selfie.length > 0);
    assert.ok(await prisma.tbl_audit_log.findFirst({ where: { action: 'verification.selfie_viewed', object_id: start.verificationId } }));

    await mod.post(`/admin/v1/verification/cases/${start.verificationId}/decision`).send({ decision: 'approve' }).expect(200);
    assert.equal((await mod.post(`/admin/v1/verification/cases/${start.verificationId}/decision`).send({ decision: 'reject', reason: 'other' })).status, 409);
    const after = await prisma.tbl_user_verification.findUnique({ where: { verification_id: BigInt(start.verificationId) } });
    assert.equal(after.selfie_key, null);
    assert.ok(after.evidence_deleted_at);
    await assert.rejects(storage.read(row.selfie_key), 'selfie file removed');

    const status = (await m.api.get(V).expect(200)).body.data;
    assert.equal(status.verified, true);
    assert.equal(status.canStart, false);
    assert.equal((await m.api.get('/api/v1/me').expect(200)).body.data.photoVerified, true);
    const viewer = await onboardedMember();
    const seen = (await viewer.api.get('/api/v1/discovery').expect(200)).body.data.items.find((p) => p.userId === m.userId);
    if (seen) assert.equal(seen.verified, true);
    assert.ok(await prisma.tbl_notification.findFirst({ where: { user_id: BigInt(m.userId), deep_link: 'zuneio://verification' } }));

    // Revoking removes the badge and lets the member try again.
    const short = await mod.post(`/admin/v1/verification/members/${m.userId}/revoke`).send({ reason: 'short' });
    assert.equal(short.status, 400);
    await mod.post(`/admin/v1/verification/members/${m.userId}/revoke`).send({ reason: 'Reported: photos show someone else.' }).expect(200);
    const revoked = (await m.api.get(V).expect(200)).body.data;
    assert.equal(revoked.verified, false);
    assert.equal(revoked.canStart, true);
  });

  it('a rejection tells the member why, and the next attempt asks for a different pose', async () => {
    const m = await onboardedMember();
    const first = await sendSelfie(m);
    await m.api.post(`${V}/${first.verificationId}/submit`).send().expect(200);
    const mod = await adminAgent('moderator');
    assert.equal((await mod.post(`/admin/v1/verification/cases/${first.verificationId}/decision`).send({ decision: 'reject' })).status, 400);
    await mod.post(`/admin/v1/verification/cases/${first.verificationId}/decision`).send({ decision: 'reject', reason: 'pose_mismatch' }).expect(200);
    const status = (await m.api.get(V).expect(200)).body.data;
    assert.equal(status.status, 'rejected');
    assert.match(status.reason, /pose/);
    assert.equal(status.canStart, true);
    const second = (await m.api.post(V).send({ mimeType: 'image/jpeg', sizeBytes: 1000 }).expect(201)).body.data;
    assert.notEqual(second.pose.code, first.pose.code);
  });

  it('needs an approved photo, refuses unusable selfies and expires unfinished attempts', async () => {
    const reg = await registerMember();
    const noPhoto = await api(reg.accessToken).post(V).send({ mimeType: 'image/jpeg', sizeBytes: 1000 });
    assert.ok(['VERIFY_NEEDS_PHOTO', 'PROFILE_INCOMPLETE'].includes(noPhoto.body.error.code), noPhoto.body.error.code);

    const m = await onboardedMember();
    const notUploaded = (await m.api.post(V).send({ mimeType: 'image/jpeg', sizeBytes: 1000 }).expect(201)).body.data;
    assert.equal((await m.api.post(`${V}/${notUploaded.verificationId}/submit`).send()).body.error.code, 'VERIFY_NOT_UPLOADED');
    const tiny = await sendSelfie(m, await testJpeg({ width: 120, height: 120 }));
    assert.equal((await m.api.post(`${V}/${tiny.verificationId}/submit`).send()).body.error.code, 'VERIFY_INVALID_FILE');
    const earlier = await prisma.tbl_user_verification.findUnique({ where: { verification_id: BigInt(notUploaded.verificationId) } });
    assert.equal(earlier.status, 'expired', 'a new attempt replaces an unfinished one');

    await prisma.tbl_user_verification.update({ where: { verification_id: BigInt(tiny.verificationId) }, data: { challenge_expires_at: new Date(Date.now() - 1000) } });
    assert.ok((await verificationSweep()) >= 1);
    const swept = await prisma.tbl_user_verification.findUnique({ where: { verification_id: BigInt(tiny.verificationId) } });
    assert.equal(swept.status, 'expired');
    assert.equal(swept.selfie_key, null);
    // Third attempt today is allowed, the fourth isn't.
    await m.api.post(V).send({ mimeType: 'image/jpeg', sizeBytes: 1000 }).expect(201);
    assert.equal((await m.api.post(V).send({ mimeType: 'image/jpeg', sizeBytes: 1000 })).status, 429);
  });
});
