import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { env } from '../src/config/env.js';
import { hmac, sealText } from '../src/common/crypto.js';
import { invalidateSettings } from '../src/common/settings.js';
import { messageContext } from '../src/modules/chat/message.codec.js';
import { handlers } from '../src/jobs/handlers.js';
import { emailProvider, storage } from '../src/providers/index.js';
import { collectPersonalData, completeDeletion } from '../src/modules/account/account.service.js';
import { utcDay } from '../src/modules/privacy/visits.service.js';
import { clearLimits, http, match, member, prisma, staff } from './setup/app.js';

const DAY = 86_400_000;
const from = (ms) => new Date(Date.now() + ms);
const files = new Map();
const real = { ...storage };
const sent = [];
const realSend = emailProvider?.send;
let plan;
let product;

before(async () => {
  // A picture with hard edges, so that what is left of it after blurring can be measured.
  const stripes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="750"><defs><pattern id="p" width="40" height="40" patternUnits="userSpaceOnUse"><rect width="20" height="40" fill="#000"/><rect x="20" width="20" height="40" fill="#fff"/></pattern></defs><rect width="600" height="750" fill="url(#p)"/></svg>');
  const photo = await sharp(stripes).jpeg().toBuffer();
  Object.assign(storage, {
    read: async (key) => {
      if (key.includes('missing')) throw new Error('no such file');
      return files.get(key) ?? photo;
    },
    write: async (key, data) => void files.set(key, data),
    remove: async (key) => void files.delete(key),
  });
  if (emailProvider) emailProvider.send = async (m) => void sent.push(m);
  plan = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'gold' } });
  product = await prisma.tbl_store_product.findFirst({ where: { platform: 'dev', plan_id: plan.plan_id } });
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'gold' }, data: { entitlements: { ...plan.entitlements, profileVisitors: true } } });
});
after(async () => {
  Object.assign(storage, real);
  if (emailProvider) emailProvider.send = realSend;
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'gold' }, data: { entitlements: plan.entitlements } });
  await prisma.$disconnect();
});

const setting = async (key, value) => {
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value }, update: { value } });
  invalidateSettings();
};
beforeEach(async () => {
  await clearLimits();
  sent.length = 0;
  for (const k of ['privacy.photo_blur_enabled', 'visits.enabled']) await setting(k, 1);
});

let n = 0;
async function withPhotos(options, count = 2, name = 'photo') {
  const m = await member(options);
  await prisma.tbl_profile_media.createMany({
    data: Array.from({ length: count }, (_, i) => ({ user_id: m.id, quarantine_key: `q/${m.id}/${i}`, public_key: `media/${m.id}/${name}-${++n}.jpg`, mime_type: 'image/jpeg', size_bytes: 1, display_order: i, moderation_status: 'approved' })),
  });
  return m;
}
const subscribe = (m) =>
  prisma.tbl_user_subscription.create({
    data: { user_id: m.id, plan_id: plan.plan_id, product_id: product.product_id, platform: 'dev', status: 'active', original_transaction_id: `privacy-${process.pid}-${++n}`, started_at: new Date(), last_verified_at: new Date(), expires_at: from(30 * DAY) },
  });
const choose = (m, choices) => m.put('/me/privacy', choices).expect(200);
const profileOf = async (viewer, m) => (await viewer.get(`/users/${m.id}/profile`).expect(200)).body.data;

// ─────────────────────────────────────────────── Photo blur

test('blurred photos: strangers never get the original’s address, matches do', async () => {
  const [a, b, c] = [await withPhotos({ name: 'Asha' }), await member({ name: 'Ravi' }), await member({ name: 'Meera' })];
  assert.equal((await profileOf(b, a)).photosBlurred, false);
  await choose(a, { blurPhotos: true });
  await match(a, c);

  const stranger = await profileOf(b, a);
  assert.equal(stranger.photosBlurred, true);
  assert.equal(stranger.photos.length, 2);
  for (const p of stranger.photos) assert.match(p.url, /\/blur-[0-9a-f]{40}\.jpg/);
  const originals = await prisma.tbl_profile_media.findMany({ where: { user_id: a.id } });
  for (const o of originals) assert.ok(!JSON.stringify(stranger).includes(o.public_key));

  const matched = await profileOf(c, a);
  assert.equal(matched.photosBlurred, false);
  for (const o of originals) assert.ok(JSON.stringify(matched).includes(o.public_key));
  // Her own preview shows what strangers see; her own page shows the photos themselves.
  assert.equal((await a.get('/me/preview').expect(200)).body.data.photosBlurred, true);

  await choose(a, { blurPhotos: false });
  assert.equal((await profileOf(b, a)).photosBlurred, false);
});

test('nothing of the photo’s detail is left in the blurred copy', async () => {
  const a = await withPhotos({}, 1);
  await choose(a, { blurPhotos: true });
  const { blur_key: key } = await prisma.tbl_media_blur.findFirst({ where: { media: { user_id: a.id } } });
  const { channels } = await sharp(files.get(key)).greyscale().stats();
  assert.ok(channels[0].stdev < 12, `the stripes are still visible (${channels[0].stdev})`);
  const meta = await sharp(files.get(key)).metadata();
  assert.ok(meta.width <= 400 && meta.height <= 400);
});

test('Discover, received likes and rewind show blurred photos too', async () => {
  const me = await withPhotos({ name: 'Viewer', gender: 'man' });
  const a = await withPhotos({ name: 'Blurry' });
  await subscribe(me);
  await choose(a, { blurPhotos: true });
  await prisma.tbl_user_like.create({ data: { actor_user_id: a.id, target_user_id: me.id, action_type: 'like' } });
  const likes = (await me.get('/discovery/likes-received').expect(200)).body.data;
  const card = (likes.items ?? likes).find((i) => i.userId === String(a.id));
  assert.equal(card.photosBlurred, true);

  await prisma.tbl_user_like.deleteMany({ where: { actor_user_id: a.id } });
  await prisma.tbl_user_pass_history.create({ data: { actor_user_id: me.id, target_user_id: a.id } });
  const back = (await me.post('/discovery/rewind', {}).expect(200)).body.data;
  assert.equal((back.profile ?? back).photosBlurred, true);

  // Every profile in the feed goes through the same step.
  const feed = (await me.get('/discovery').expect(200)).body.data;
  const originals = (await prisma.tbl_profile_media.findMany({ where: { user_id: a.id } })).map((m) => m.public_key);
  for (const o of originals) assert.ok(!JSON.stringify(feed).includes(o));
});

test('a photo that cannot be blurred is left out, not shown', async () => {
  const [a, b] = [await withPhotos({}, 1, 'missing'), await member()];
  await choose(a, { blurPhotos: true });
  const seen = await profileOf(b, a);
  assert.equal(seen.photosBlurred, true);
  assert.deepEqual(seen.photos, []);
});

test('a new photo is blurred too, and a deleted one takes its copy along', async () => {
  const [a, b] = [await withPhotos({}, 1), await member()];
  await choose(a, { blurPhotos: true });
  await prisma.tbl_profile_media.create({ data: { user_id: a.id, quarantine_key: `q/${a.id}/late`, public_key: `media/${a.id}/late.jpg`, mime_type: 'image/jpeg', size_bytes: 1, display_order: 5, moderation_status: 'approved' } });
  const seen = await profileOf(b, a);
  assert.equal(seen.photos.length, 2);
  const copies = () => [...files.keys()].filter((k) => k.startsWith(`media/${a.id}/blur-`)).length;
  assert.equal(copies(), 2);
  await a.del(`/me/media/${seen.photos[1].id}`).expect(200);
  assert.equal(copies(), 1);
});

test('switched off by staff: nobody new can blur, and nobody’s photos come out of hiding', async () => {
  const [a, b, c] = [await withPhotos(), await member(), await withPhotos()];
  await choose(a, { blurPhotos: true });
  await setting('privacy.photo_blur_enabled', 0);
  assert.equal((await profileOf(b, a)).photosBlurred, true);
  assert.equal((await c.put('/me/privacy', { blurPhotos: true }).expect(403)).body.error.code, 'PHOTO_BLUR_OFF');
  await choose(a, { blurPhotos: false });
  assert.equal((await profileOf(b, a)).photosBlurred, false);
});

// ─────────────────────────────────────────────── Chat photos

test('photos received in chat start covered when the member wants that', async () => {
  const [a, b] = [await member(), await member()];
  const c = await match(a, b);
  const { message_id: id } = await c.say(b, '', { kind: 'photo' });
  await prisma.tbl_message_attachment.create({ data: { conversation_id: c.conversationId, uploader_user_id: b.id, message_id: id, kind: 'photo', quarantine_key: `qc/${id}`, storage_key: `chat/${id}.jpg`, mime_type: 'image/jpeg', size_bytes: 1, status: 'ready', safety_check: 'clear' } });
  const photo = async (m) => (await m.get(`/conversations/${c.conversationId}/messages`).expect(200)).body.data.items[0].attachment;
  assert.equal((await photo(a)).blurred, false);
  await choose(a, { blurChatPhotos: true });
  assert.equal((await photo(a)).blurred, true);
  assert.equal((await photo(a)).coveredByChoice, true);
  assert.equal((await photo(b)).blurred, false); // the sender's own
});

// ─────────────────────────────────────────────── Visitors

test('visits: a count for everyone, names only when both share', async () => {
  const [owner, open, shy] = [await member({ name: 'Owner' }), await withPhotos({ name: 'Open' }), await member({ name: 'Shy' })];
  await choose(open, { shareVisits: true });
  for (const m of [open, open, shy]) await m.post(`/users/${owner.id}/visit`, {}).expect(200);

  let v = (await owner.get('/me/visitors').expect(200)).body.data;
  assert.deepEqual([v.week, v.weekBefore, v.included, v.items, v.days], [2, 0, false, null, null]);

  await subscribe(owner);
  v = (await owner.get('/me/visitors').expect(200)).body.data;
  assert.equal(v.days.length, 30);
  assert.equal(v.days.at(-1).visitors, 2);
  assert.equal(v.items, null, 'she doesn’t share hers, so no names');

  await choose(owner, { shareVisits: true });
  v = (await owner.get('/me/visitors').expect(200)).body.data;
  assert.deepEqual(v.items.map((i) => [i.displayName, i.visitedOn, i.visitDays, i.liked]), [['Open', utcDay().toISOString().slice(0, 10), 1, false]]);
  await owner.post('/discovery/action', { targetUserId: String(open.id), action: 'like' }).expect(200);
  assert.equal((await owner.get('/me/visitors').expect(200)).body.data.items[0].liked, true);
  assert.ok(!JSON.stringify(v).includes('Shy'));

  // Stopping to share takes the name away at once, also for earlier visits; starting again doesn't name old private ones.
  await choose(open, { shareVisits: false });
  assert.deepEqual((await owner.get('/me/visitors').expect(200)).body.data.items, []);
  await choose(shy, { shareVisits: true });
  assert.deepEqual((await owner.get('/me/visitors').expect(200)).body.data.items, []);
});

test('who is never counted or named', async () => {
  const owner = await member();
  await subscribe(owner);
  await choose(owner, { shareVisits: true });
  const visit = async (m) => {
    await choose(m, { shareVisits: true });
    await m.post(`/users/${owner.id}/visit`, {}).expect(200);
  };
  const [matched, blocked, incognito, later] = [await member(), await member(), await member(), await member()];
  await match(owner, matched);
  await prisma.tbl_user_block.create({ data: { blocker_user_id: owner.id, blocked_user_id: blocked.id } });
  await prisma.tbl_user_visibility_setting.create({ data: { user_id: incognito.id, incognito_until: from(DAY) } });
  for (const m of [matched, blocked, incognito]) await visit(m);
  await owner.post(`/users/${owner.id}/visit`, {}).expect(200);
  assert.equal(await prisma.tbl_profile_visit.count({ where: { owner_user_id: owner.id } }), 0);

  // Counted when they came, but blocked or hidden since: no name any more.
  await visit(later);
  assert.equal((await owner.get('/me/visitors').expect(200)).body.data.items.length, 1);
  await prisma.tbl_user_visibility_setting.create({ data: { user_id: later.id, incognito_until: from(DAY) } });
  assert.equal((await owner.get('/me/visitors').expect(200)).body.data.items.length, 0);
  await prisma.tbl_user_visibility_setting.deleteMany({ where: { user_id: later.id } });
  await prisma.tbl_user_block.create({ data: { blocker_user_id: later.id, blocked_user_id: owner.id } });
  assert.equal((await owner.get('/me/visitors').expect(200)).body.data.items.length, 0);
});

test('visitors come in pages, old visits go, and it can be switched off', async () => {
  const owner = await member();
  await subscribe(owner);
  await choose(owner, { shareVisits: true });
  const people = [];
  for (let i = 0; i < 33; i++) people.push(await member());
  await prisma.tbl_privacy_setting.createMany({ data: people.map((p) => ({ user_id: p.id, share_visits: true, updated_date: new Date() })) });
  await prisma.tbl_profile_visit.createMany({ data: people.map((p, i) => ({ owner_user_id: owner.id, viewer_user_id: p.id, visit_day: utcDay(), shared: true, last_at: from(-i * 1000) })) });
  const first = (await owner.get('/me/visitors').expect(200)).body.data;
  assert.deepEqual([first.items.length, first.nextOffset], [30, 30]);
  const second = (await owner.get('/me/visitors?offset=30').expect(200)).body.data;
  assert.deepEqual([second.items.length, second.nextOffset], [3, null]);
  assert.equal(new Set([...first.items, ...second.items].map((i) => i.userId)).size, 33);

  await prisma.tbl_profile_visit.updateMany({ where: { viewer_user_id: people[0].id }, data: { visit_day: utcDay(from(-40 * DAY)) } });
  await handlers['visits.sweep']({});
  assert.equal(await prisma.tbl_profile_visit.count({ where: { owner_user_id: owner.id } }), 32);

  await setting('visits.enabled', 0);
  assert.equal((await owner.get('/me/visitors').expect(403)).body.error.code, 'VISITS_OFF');
  await people[0].post(`/users/${owner.id}/visit`, {}).expect(200);
  assert.equal(await prisma.tbl_profile_visit.count({ where: { owner_user_id: owner.id } }), 32);
  assert.equal((await people[1].put('/me/privacy', { shareVisits: true }).expect(403)).body.error.code, 'VISITS_OFF');
});

// ─────────────────────────────────────────────── Privacy and security pages

test('the privacy page says what is on, and never where someone is', async () => {
  const a = await withPhotos();
  await a.put('/me/visibility', { hiddenFields: ['profession'] }).expect(200);
  const p = (await a.get('/me/privacy').expect(200)).body.data;
  assert.deepEqual(p.choices, { blurPhotos: false, blurChatPhotos: false, shareVisits: false });
  assert.deepEqual(p.profile.hiddenFields, ['profession']);
  assert.equal(p.location.stored, true);
  assert.ok(!JSON.stringify(p).includes('te7ud2'));
  assert.deepEqual(p.consents.find((c) => c.purpose === 'marketing').granted, false);
  await a.put('/me/privacy', {}).expect(400);
  await a.put('/me/privacy', { blurPhotos: 'yes' }).expect(400);
});

const signIn = async (m, device) => {
  await clearLimits();
  await prisma.tbl_otp_request.create({ data: { channel: 'email', identifier: m.email, code_hash: hmac(env.OTP_HASH_SECRET, `${m.email}:123456`), expires_at: from(60_000) } });
  const r = await http.post('/api/v1/auth/otp/verify').send({ channel: 'email', identifier: m.email, code: '123456', device }).expect(200);
  const token = r.body.data.accessToken;
  return { ...r.body.data, get: (path) => http.get(`/api/v1${path}`).set('Authorization', `Bearer ${token}`), post: (path, b) => http.post(`/api/v1${path}`).set('Authorization', `Bearer ${token}`).send(b) };
};

test('a sign-in on a new device is announced once; a known one is not', async () => {
  const m = await member();
  const told = () => prisma.tbl_notification.count({ where: { user_id: m.id, title: 'New sign-in to your account' } });
  await signIn(m, { deviceId: 'phone-1', deviceName: 'iPhone', platform: 'ios' });
  assert.equal(await told(), 0, 'nothing to compare with yet');
  await signIn(m, { deviceId: 'phone-1', deviceName: 'iPhone', platform: 'ios' });
  assert.equal(await told(), 0);
  const second = await signIn(m, { deviceId: 'phone-2', deviceName: 'Android <b>phone</b>', platform: 'android' });
  assert.equal(await told(), 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, m.email);
  assert.match(sent[0].text, /opened on a new device: Android/);
  assert.ok(!sent[0].html.includes('<b>'));
  const s = (await second.get('/me/security').expect(200)).body.data;
  assert.equal(s.events[0].type, 'sign_in');
  assert.deepEqual([s.events[0].newDevice, s.events[1].newDevice, s.events[0].detail], [true, false, 'email']);
  assert.match(s.email, /^m•••@/);
  assert.ok(!JSON.stringify(s).includes(m.email));
  assert.ok(!/ip/i.test(Object.keys(s.events[0]).join()));
});

test('signing out every other device ends them and their notifications, and keeps this one', async () => {
  const m = await member();
  const one = await signIn(m, { deviceId: 'p1' });
  const two = await signIn(m, { deviceId: 'p2' });
  await prisma.tbl_device_token.createMany({ data: ['p1', 'p2'].map((d) => ({ user_id: m.id, token: `token-${m.id}-${d}`, platform: 'android', device_id: d })) });
  assert.equal((await two.post('/me/security/sign-out-others', {}).expect(200)).body.data.ended, 2); // p1 and the test's own session
  await one.get('/me/security').expect(401);
  await m.get('/me/security').expect(401);
  const s = (await two.get('/me/security').expect(200)).body.data;
  assert.equal(s.devices.length, 1);
  assert.equal(s.devices[0].current, true);
  assert.equal(s.events[0].type, 'signed_out_others');
  assert.deepEqual((await prisma.tbl_device_token.findMany({ where: { user_id: m.id } })).map((t) => t.device_id), ['p2']);
  assert.equal((await two.post('/me/security/sign-out-others', {}).expect(200)).body.data.ended, 0);
});

test('signing out one device stops its notifications; a refresh names an older session’s device', async () => {
  const m = await member();
  const old = await signIn(m, {});
  const refreshed = (await http.post('/api/v1/auth/token/refresh').send({ refreshToken: old.refreshToken, deviceId: 'late-name' }).expect(200)).body.data;
  const session = await prisma.tbl_user_session.findFirst({ where: { user_id: m.id, device_id: 'late-name', revoked_at: null } });
  assert.ok(session && refreshed.accessToken);
  await prisma.tbl_device_token.create({ data: { user_id: m.id, token: `token-${m.id}`, platform: 'ios', device_id: 'late-name' } });
  await m.del(`/me/sessions/${session.session_id}`).expect(200);
  assert.equal(await prisma.tbl_device_token.count({ where: { user_id: m.id } }), 0);
});

// ─────────────────────────────────────────────── On a date

test('the emergency button’s date: agreed, in person, about now, and still there after an unmatch', async () => {
  const [a, b, c] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' }), await member()];
  const m = await match(a, b);
  const ctx = messageContext(m.conversationId);
  const plan = async (activity, startsAt, status = 'accepted') => {
    const msg = await m.say(b, '', { kind: 'date' });
    return prisma.tbl_date_plan.create({ data: { message_id: msg.message_id, activity, starts_at: startsAt, status, details_enc: sealText(JSON.stringify({ place: 'Cafe', note: null }), `${ctx}:date`) } });
  };
  const now = async (who) => (await who.get('/safety/date-now').expect(200)).body.data.date;
  await plan('video', from(-600_000));
  await plan('coffee', from(-600_000), 'proposed');
  await plan('coffee', from(2 * 3_600_000));
  await plan('coffee', from(-7 * 3_600_000));
  assert.equal(await now(a), null);
  const real = await plan('dinner', from(-600_000));
  assert.deepEqual({ ...(await now(a)), startsAt: null }, { planId: String(real.plan_id), activity: 'dinner', place: 'Cafe', startsAt: null, withName: 'Ravi' });
  assert.equal((await now(b)).withName, 'Asha');
  assert.equal(await now(c), null);
  await a.post(`/matches/${m.matchId}/unmatch`, {}).expect(200);
  assert.equal((await now(a)).withName, 'Ravi');
});

// ─────────────────────────────────────────────── Staff, data rights

test('staff see totals and can switch both off; the app is told', async () => {
  const admin = await staff();
  const { items } = (await admin.get('/extras/overview').expect(200)).body.data;
  const blur = items.find((i) => i.key === 'photoBlur');
  assert.equal(blur.plans, null);
  assert.ok(blur.usage[0].value > 0);
  // Members without a subscription don't get names; which paid plans do is up to staff.
  const { plans } = items.find((i) => i.key === 'profileVisitors');
  assert.ok(plans.includes('Gold') && !plans.includes('Free'), plans.join());
  const features = async () => (await http.get('/api/v1/config').expect(200)).body.data.features;
  assert.deepEqual([(await features()).photoBlur, (await features()).profileVisitors, (await features()).privacyCentre, (await features()).securityCentre], [true, true, true, true]);
  await admin.put('/config/settings/visits.enabled', { value: 0 }).expect(200);
  assert.equal((await features()).profileVisitors, false);
  await admin.put('/config/settings/visits.keep_days', { value: 1 }).expect(400);
});

test('a member’s copy has their choices and visits; deleting removes them and the blurred files', async () => {
  const [a, b] = [await withPhotos(), await member()];
  await choose(a, { blurPhotos: true, shareVisits: true });
  await a.post(`/users/${b.id}/visit`, {}).expect(200);
  await b.post(`/users/${a.id}/visit`, {}).expect(200);
  const copy = await collectPersonalData(a.id);
  assert.deepEqual(copy.privacyChoices, { blurPhotos: true, blurChatPhotos: false, shareVisits: true });
  assert.deepEqual(copy.profilesOpened.map((p) => [p.memberId, p.shared]), [[String(b.id), true]]);
  assert.ok([...files.keys()].some((k) => k.startsWith(`media/${a.id}/blur-`)));

  const request = await prisma.tbl_user_deletion_request.create({ data: { user_id: a.id, previous_status: 'active', due_at: from(-1000) } });
  assert.equal(await completeDeletion(request.request_id), true);
  assert.equal(await prisma.tbl_privacy_setting.count({ where: { user_id: a.id } }), 0);
  assert.equal(await prisma.tbl_profile_visit.count({ where: { OR: [{ owner_user_id: a.id }, { viewer_user_id: a.id }] } }), 0);
  assert.ok(![...files.keys()].some((k) => k.startsWith(`media/${a.id}/`)));
});
