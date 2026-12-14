import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { invalidateSettings } from '../src/common/settings.js';
import { storage } from '../src/providers/index.js';
import { recomputeEligibility } from '../src/modules/profiles/profile.helpers.js';
import { clearLimits, http, member, prisma } from './setup/app.js';

const real = { ...storage };
before(async () => {
  const file = await sharp({ create: { width: 400, height: 500, channels: 3, background: '#a67' } }).png().toBuffer();
  Object.assign(storage, { read: async () => file, write: async () => {}, remove: async () => {} });
});
after(() => Object.assign(storage, real));
beforeEach(clearLimits);

const setting = async (setting_key, value) => {
  await prisma.tbl_app_setting.upsert({ where: { setting_key }, create: { setting_key, value }, update: { value } });
  invalidateSettings();
};
const photos = (user, n, moderation_status = 'approved') =>
  prisma.tbl_profile_media.createMany({
    data: Array.from({ length: n }, (_, i) => ({ user_id: user.id, quarantine_key: `q/${user.id}/${moderation_status}/${i}`, public_key: `m/${user.id}/${moderation_status}/${i}`, mime_type: 'image/jpeg', size_bytes: 1, display_order: i, moderation_status })),
  });
/** Someone at the last step of signing up. */
const newcomer = async () => {
  const user = await member({ eligible: false });
  await prisma.tbl_user_master.update({ where: { user_id: user.id }, data: { account_status: 'onboarding' } });
  return user;
};
const startUpload = (user) => user.post('/me/media/upload-url', { mimeType: 'image/png', sizeBytes: 1000 });
const add = async (user) => {
  const { body } = await startUpload(user).expect(201);
  return user.post(`/me/media/${body.data.mediaId}/complete`, {});
};

test('signing up needs every photo slot filled', async () => {
  const { body } = await http.get('/api/v1/config').expect(200);
  assert.equal(body.data.limits.photosToJoin, 6);
  assert.equal(body.data.limits.maxPhotos, 6);

  const user = await newcomer();
  let res = await user.post('/me/onboarding/complete', {}).expect(400);
  assert.equal(res.body.error.message, 'Still needed: Add 6 photos');
  for (let i = 0; i < 5; i++) assert.equal((await add(user)).status, 200);
  res = await user.post('/me/onboarding/complete', {}).expect(400);
  assert.equal(res.body.error.code, 'PROFILE_INCOMPLETE');
  assert.equal(res.body.error.message, 'Still needed: Add 1 more photo');

  await add(user);
  res = await user.post('/me/onboarding/complete', {}).expect(200);
  assert.equal(res.body.data.accountStatus, 'active');
  assert.equal((await startUpload(user).expect(400)).body.error.code, 'MEDIA_LIMIT_REACHED');
});

test('a rejected photo has to be replaced, and a failed upload takes no slot', async () => {
  const user = await newcomer();
  await photos(user, 4);
  await photos(user, 2, 'rejected');
  for (let i = 0; i < 4; i++) await startUpload(user).expect(201); // the app was closed before these finished
  let me = (await user.get('/me').expect(200)).body.data;
  assert.equal(me.photos.length, 6, 'unfinished uploads are not shown');
  assert.deepEqual(me.completeness.blocking.map((b) => b.label), ['Add 2 more photos']);
  await add(user);
  await add(user);
  me = (await user.get('/me').expect(200)).body.data;
  assert.deepEqual(me.completeness.blocking, []);
  await user.post('/me/onboarding/complete', {}).expect(200);
});

test('uploads started together can’t go over the limit', async () => {
  const user = await newcomer();
  await photos(user, 5);
  const [a, b] = [await startUpload(user).expect(201), await startUpload(user).expect(201)];
  await user.post(`/me/media/${a.body.data.mediaId}/complete`, {}).expect(200);
  const res = await user.post(`/me/media/${b.body.data.mediaId}/complete`, {}).expect(400);
  assert.equal(res.body.error.code, 'MEDIA_LIMIT_REACHED');
});

test('members who have already joined stay visible with fewer photos', async () => {
  const user = await member();
  await photos(user, 1);
  assert.equal(await recomputeEligibility(user.id), true);
});

test('the rule follows the number of slots, and can be switched off', async () => {
  const user = await newcomer();
  await photos(user, 1);
  try {
    await setting('discovery.max_photos', 3);
    assert.equal((await http.get('/api/v1/config')).body.data.limits.photosToJoin, 3);
    assert.equal((await user.post('/me/onboarding/complete', {}).expect(400)).body.error.message, 'Still needed: Add 2 more photos');
    await setting('discovery.require_all_photos', 0);
    assert.equal((await http.get('/api/v1/config')).body.data.limits.photosToJoin, 1);
    await user.post('/me/onboarding/complete', {}).expect(200);
  } finally {
    await prisma.tbl_app_setting.deleteMany({ where: { setting_key: { in: ['discovery.max_photos', 'discovery.require_all_photos'] } } });
    invalidateSettings();
  }
});
