import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { invalidateSettings } from '../src/common/settings.js';
import { env } from '../src/config/env.js';
import { clearLimits, http, member, prisma, staff } from './setup/app.js';

/** What staff see on the Overview: the work that waits in clubs and events, and what was decided without them. */
const SETTINGS = ['community.clubs_enabled', 'community.feed_enabled', 'community.meetups_enabled'];
const RUN = Date.now().toString(36);
const set = async (on, keys = SETTINGS) => {
  for (const setting_key of keys) await prisma.tbl_app_setting.upsert({ where: { setting_key }, create: { setting_key, value: on }, update: { value: on } });
  invalidateSettings();
};
const provider = env.MODERATION_PROVIDER;
let admin, club, city;

before(async () => {
  await clearLimits();
  admin = await staff();
  club = await prisma.tbl_club.create({ data: { name: `Readers ${RUN}`, about: 'What we read' } });
  city = await prisma.tbl_city_master.create({ data: { name: `Town ${RUN}`, state_name: 'Gujarat', center_geohash: 'te7ud', radius_km: 30 } });
});
after(async () => {
  env.MODERATION_PROVIDER = provider;
  // Photos without a file: Discover must not meet them in another test.
  await prisma.tbl_profile_media.deleteMany({ where: { quarantine_key: { startsWith: `q/${RUN}/` } } });
  await prisma.tbl_event.deleteMany({ where: { city_id: city.city_id } });
  await prisma.tbl_club.delete({ where: { club_id: club.club_id } });
  await prisma.tbl_city_master.delete({ where: { city_id: city.city_id } });
  await prisma.tbl_app_setting.deleteMany({ where: { setting_key: { in: SETTINGS } } });
  invalidateSettings();
});
const overview = async () => (await admin.get('/dashboard').expect(200)).body.data;

test('new posts, comments and suggested events are counted, and only while they are on', async () => {
  await set(0);
  assert.deepEqual((await overview()).community, { newPosts: null, suggestions: null });
  await set(1);
  const { community: was } = await overview();
  const a = await member();
  const old = new Date(Date.now() - 2 * 86_400_000);
  const post = await prisma.tbl_club_post.create({ data: { club_id: club.club_id, user_id: a.id, body: 'A good one' } });
  await prisma.tbl_club_post.create({ data: { club_id: club.club_id, user_id: a.id, body: 'From before', created_date: old } });
  await prisma.tbl_club_post.create({ data: { club_id: club.club_id, user_id: a.id, body: 'Taken down', status: 'removed' } });
  await prisma.tbl_club_comment.create({ data: { post_id: post.post_id, user_id: a.id, body: 'Agreed' } });
  await prisma.tbl_event.create({ data: { title: 'Book swap', about: 'Bring one, take one', city_id: city.city_id, place: 'Town library', starts_at: new Date(Date.now() + 5 * 86_400_000), status: 'suggested', suggested_by: a.id } });
  const { community: now } = await overview();
  assert.deepEqual(now, { newPosts: was.newPosts + 2, suggestions: was.suggestions + 1 });
  await set(0, ['community.feed_enabled']);
  assert.deepEqual((await overview()).community, { newPosts: null, suggestions: was.suggestions + 1 });
});

test('says which checks run by themselves, and counts only what no person decided', async () => {
  const { checks: was } = await overview();
  const a = await member();
  const photo = (moderation_status, extra = {}) =>
    prisma.tbl_profile_media.create({ data: { user_id: a.id, quarantine_key: `q/${RUN}/${Math.random()}`, mime_type: 'image/jpeg', size_bytes: 1, moderation_status, auto_check_result: '{"check":"x"}', ...extra } });
  await photo('approved');
  await photo('rejected');
  await photo('rejected', { reviewed_by: 1n });
  await photo('pending_review');
  await photo('approved', { auto_check_result: null });
  const { checks: now } = await overview();
  assert.deepEqual([now.photos.approved - was.photos.approved, now.photos.refused - was.photos.refused], [1, 1]);

  env.MODERATION_PROVIDER = 'manual';
  assert.equal((await overview()).checks.photos.on, false);
  env.MODERATION_PROVIDER = 'local';
  assert.equal((await overview()).checks.photos.on, true);
  assert.equal((await overview()).checks.videos.on, Boolean(env.FFMPEG_PATH));
});

test('totals for staff who may see them, and nothing about who', async () => {
  const body = JSON.stringify(await overview());
  assert.ok(!body.includes('Readers') && !body.includes('Book swap'));
  await http.get('/admin/v1/dashboard').expect(401);
});
