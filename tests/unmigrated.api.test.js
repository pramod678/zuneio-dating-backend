import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { sealText } from '../src/common/crypto.js';
import { invalidateSettings } from '../src/common/settings.js';
import { messageContext } from '../src/modules/chat/message.codec.js';
import { devPurchaseToken } from '../src/providers/billing/devBilling.js';
import { handlers } from '../src/jobs/handlers.js';
import { clearLimits, http, match, member, prisma, staff } from './setup/app.js';

/**
 * The API deployed before its database migrations: what members already had keeps working. The tables are
 * renamed, not dropped, and renamed back afterwards.
 */
const TABLES = ['tbl_user_personality', 'tbl_recommendation_feedback', 'tbl_ai_usage', 'tbl_trusted_contact', 'tbl_contact_opt_out', 'tbl_date_checkin', 'tbl_user_travel', 'tbl_reward_entry', 'tbl_scheduled_message', 'tbl_message_filter', 'tbl_match_collection_item', 'tbl_match_collection', 'tbl_boost_schedule', 'tbl_media_blur', 'tbl_privacy_setting', 'tbl_profile_visit', 'tbl_shared_event', 'tbl_shared_memory', 'tbl_shared_song', 'tbl_pair_game', 'tbl_pair_challenge', 'tbl_product_bonus', 'tbl_profile_spotlight', 'tbl_profile_theme', 'tbl_gift_sent', 'tbl_gift_item', 'tbl_friend_vouch', 'tbl_mystery_pick', 'tbl_friend', 'tbl_friend_code', 'tbl_group', 'tbl_group_member', 'tbl_group_message', 'tbl_group_plan', 'tbl_group_plan_answer', 'tbl_story_view', 'tbl_story', 'tbl_chat_video', 'tbl_club_comment', 'tbl_club_post_like', 'tbl_club_post', 'tbl_club_member', 'tbl_club', 'tbl_event_guest', 'tbl_event', 'tbl_partner_offer'];
const COMMUNITY = ['community.clubs_enabled', 'community.feed_enabled', 'community.meetups_enabled'];
const rename = (from, to) => prisma.$executeRawUnsafe(`ALTER TABLE "${from}" RENAME TO "${to}"`);

before(async () => {
  await clearLimits();
  for (const t of TABLES) await rename(t, `${t}_away`);
  // Off by default: switched on here, so that their pages are asked for their tables.
  for (const setting_key of COMMUNITY) await prisma.tbl_app_setting.upsert({ where: { setting_key }, create: { setting_key, value: 1 }, update: { value: 1 } });
  invalidateSettings();
});
after(async () => {
  for (const t of TABLES) await rename(`${t}_away`, t);
  await prisma.tbl_app_setting.deleteMany({ where: { setting_key: { in: COMMUNITY } } });
});

test('signed-in members can still use everything that was there before', async () => {
  const [a, b] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' })];
  await http.get('/api/v1/config').expect(200);
  for (const path of ['/me', '/me/calendar', '/me/preview', '/growth/invite', '/discovery', '/discovery/likes-received', '/discovery/spotlight', '/plans', '/me/entitlements', '/me/purchases', '/me/profile-theme', '/stories', '/clubs', '/clubs/feed', '/events', '/events/mine', '/offers', '/conversations', `/users/${b.id}/profile`, '/matches']) await a.get(path).expect(200);
  await a.put('/me/location', { latitude: 19.08, longitude: 72.88 }).expect(200);
  assert.match((await prisma.tbl_user_location_cell.findUnique({ where: { user_id: a.id } })).geohash, /^te7/);
  await a.put('/me/account/consents', { purpose: 'location', granted: false }).expect(200);
  assert.equal(await prisma.tbl_user_location_cell.count({ where: { user_id: a.id } }), 0);
});

test('buying, staff credits and the gift shop without their tables', async () => {
  const a = await member();
  const admin = await staff();
  // A purchase of what was on sale before is recorded as usual.
  const before = await prisma.tbl_user_credit.count({ where: { user_id: a.id } });
  await a.post('/purchases/verify', { platform: 'dev', productId: 'zuneio.boost.5', purchaseToken: devPurchaseToken('zuneio.boost.5') }).expect(200);
  assert.equal(await prisma.tbl_user_credit.count({ where: { user_id: a.id } }), before + 1);
  await admin.post(`/users/${a.id}/credits`, { type: 'boost', quantity: 1, reason: 'testing' }).expect(201);
  assert.equal((await admin.post(`/users/${a.id}/credits`, { type: 'gift', quantity: 1, reason: 'testing' }).expect(409)).body.error.code, 'NOT_MIGRATED');
  assert.equal((await admin.get('/gifts').expect(200)).body.data.ready, false);
  await admin.get('/billing/plans').expect(200);
  await admin.get('/extras/overview').expect(200);
  assert.equal((await http.get('/api/v1/config').expect(200)).body.data.features.gifts, false);
  assert.deepEqual((await a.get('/gifts').expect(200)).body.data.items, []);
});

test('staff see that clubs, events and offers wait for the database change', async () => {
  const admin = await staff();
  for (const path of ['/community/clubs', '/community/posts', '/community/events', '/offers']) assert.equal((await admin.get(path).expect(200)).body.data.ready, false);
  assert.equal((await admin.post('/community/clubs', { name: 'Walkers', about: 'For people who like to walk' }).expect(409)).body.error.code, 'NOT_MIGRATED');
  assert.deepEqual((await admin.get('/dashboard').expect(200)).body.data.community, { newPosts: null, suggestions: null });
});

test('calling off a date still works', async () => {
  const [a, b] = [await member(), await member()];
  const m = await match(a, b);
  const ctx = messageContext(m.conversationId);
  const msg = await prisma.tbl_message.create({ data: { conversation_id: m.conversationId, sender_user_id: b.id, body_enc: sealText('', ctx), kind: 'date' } });
  const plan = await prisma.tbl_date_plan.create({
    data: { message_id: msg.message_id, activity: 'coffee', starts_at: new Date(Date.now() + 3_600_000), status: 'accepted', details_enc: sealText(JSON.stringify({ place: 'Cafe', note: null }), `${ctx}:date`) },
  });
  await a.post(`/conversations/${m.conversationId}/dates/${plan.plan_id}/cancel`).expect(200);
  assert.equal((await prisma.tbl_date_plan.findUnique({ where: { plan_id: plan.plan_id } })).status, 'cancelled');
});

test('the scheduled sweeps wait quietly', async () => {
  await handlers['checkins.sweep']({});
  await handlers['travel.sweep']({});
  await handlers['dates.sweep']({});
  await handlers['visits.sweep']({});
  await handlers['stories.sweep']({});
});
