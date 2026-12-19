import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { collectPersonalData } from '../src/modules/account/account.service.js';
import { ownerTemplate, requireReverification } from '../src/modules/verification/verification.service.js';
import { clearLimits, member, prisma, staff } from './setup/app.js';

/** The app promises that a member's face template goes when their badge does. */
const template = Buffer.from(new Float32Array(128).fill(0.1).buffer).toString('base64');
let admin;

before(async () => {
  await clearLimits();
  admin = await staff();
});

const verified = async () => {
  const m = await member();
  await prisma.tbl_user_master.update({ where: { user_id: m.id }, data: { photo_verified_at: new Date() } });
  const add = (at) =>
    prisma.tbl_user_verification.create({
      data: { user_id: m.id, method: 'face_scan', provider: 'local', pose_code: 'face_scan', status: 'approved', challenge_expires_at: at, decided_at: at, provider_ref: JSON.stringify({ decision: 'approve', reason: 'match', distance: 0.3, template }) },
    });
  // Verified twice: both hold one.
  await add(new Date(Date.now() - 86_400_000));
  await add(new Date());
  return m;
};
const kept = async (m) => (await prisma.tbl_user_verification.findMany({ where: { user_id: m.id }, orderBy: { verification_id: 'asc' } })).map((v) => JSON.parse(v.provider_ref));

test('a face template goes with the badge, and what the check found stays', async () => {
  const m = await verified();
  const other = await verified();
  assert.equal((await ownerTemplate(m.id)).length, 128);
  await admin.post(`/verification/members/${m.id}/revoke`, { reason: 'Photos of someone else' }).expect(200);
  assert.equal(await ownerTemplate(m.id), null);
  assert.deepEqual(await kept(m), Array(2).fill({ decision: 'approve', reason: 'match', distance: 0.3 }));
  assert.equal((await ownerTemplate(other.id)).length, 128, 'nobody else’s');
});

test('it also goes when everyone is asked to verify again', async () => {
  const m = await verified();
  const { admin_id } = await prisma.tbl_admin_user.findFirst();
  await requireReverification({ admin_id });
  assert.equal((await kept(m)).some((r) => 'template' in r), false);
});

test('a member’s copy of their data says that one is kept, without the numbers', async () => {
  const m = await verified();
  const { photoVerification } = await collectPersonalData(m.id);
  assert.deepEqual(photoVerification.map((v) => v.faceTemplateKept), [true, true]);
  assert.equal(JSON.stringify(photoVerification).includes(template), false);
});
