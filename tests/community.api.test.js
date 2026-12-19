import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { openText } from '../src/common/crypto.js';
import { invalidateSettings } from '../src/common/settings.js';
import { env } from '../src/config/env.js';
import { handlers } from '../src/jobs/handlers.js';
import { collectPersonalData, completeDeletion } from '../src/modules/account/account.service.js';
import { evidenceContext } from '../src/modules/safety/safety.service.js';
import { moderationProvider, storage } from '../src/providers/index.js';
import { clearLimits, http, match, member, prisma, redis, staff } from './setup/app.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const inDays = (n) => new Date(Date.now() + n * DAY);
const data = (r) => r.body.data;
const code = (r) => r.body.error.code;
const ids = (list) => list.map((x) => x.id);

const files = new Map();
const real = { read: storage.read, write: storage.write, remove: storage.remove, checkImage: moderationProvider.checkImage, provider: env.MODERATION_PROVIDER };
let verdict;
let jpeg;
let admin;
let ahmedabad;
let pune;
/** These tests' own names: clubs and cities are unique, and the test database is kept. */
const RUN = Date.now().toString(36);
let made = 0;

const DEFAULTS = {
  'community.clubs_enabled': 1,
  'community.feed_enabled': 1,
  'community.meetups_enabled': 1,
  'community.suggestions_enabled': 1,
  'community.tickets_enabled': 1,
  'community.featured_enabled': 1,
  'community.posts_after_days': 0,
  'community.posts_per_day': 5,
  'community.comments_per_day': 50,
  'community.clubs_join_max': 20,
  'community.suggestions_per_month': 3,
  'community.remind_hours': 3,
};
const setting = async (key, value) => {
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value }, update: { value } });
  invalidateSettings();
};

before(async () => {
  storage.read = async (key) => {
    if (!files.has(key)) throw new Error('no such file');
    return files.get(key);
  };
  storage.write = async (key, buf) => void files.set(key, buf);
  storage.remove = async (key) => void files.delete(key);
  moderationProvider.checkImage = async () => {
    if (verdict instanceof Error) throw verdict;
    return verdict;
  };
  env.MODERATION_PROVIDER = 'local';
  jpeg = await sharp({ create: { width: 60, height: 40, channels: 3, background: '#3a6' } }).withExif({ IFD3: { GPSLatitude: '23/1 1/1 0/1', GPSLatitudeRef: 'N' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
  admin = await staff();
  // Members in these tests live in Ahmedabad (te7ud2).
  ahmedabad = await prisma.tbl_city_master.create({ data: { name: `Ahmedabad ${RUN}`, center_geohash: 'te7ud', radius_km: 5 } });
  pune = await prisma.tbl_city_master.create({ data: { name: `Pune ${RUN}`, center_geohash: 'tek3k', radius_km: 30 } });
});
after(async () => {
  Object.assign(storage, { read: real.read, write: real.write, remove: real.remove });
  moderationProvider.checkImage = real.checkImage;
  env.MODERATION_PROVIDER = real.provider;
  await prisma.tbl_event.deleteMany();
  await prisma.tbl_club.deleteMany();
  await prisma.tbl_city_master.deleteMany({ where: { city_id: { in: [ahmedabad.city_id, pune.city_id] } } });
  await prisma.tbl_app_setting.deleteMany({ where: { setting_key: { startsWith: 'community.' } } });
});
beforeEach(async () => {
  await clearLimits();
  const keys = await redis.keys('club:told:*');
  if (keys.length) await redis.del(keys);
  verdict = { decision: 'approve', reason: null };
  files.clear();
  await prisma.tbl_event.deleteMany();
  await prisma.tbl_club.deleteMany();
  for (const [k, v] of Object.entries(DEFAULTS)) await setting(k, v);
});

const newClub = async (body = {}) => data(await admin.post('/community/clubs', { name: `Walkers ${RUN} ${++made}`, about: 'For people who like to walk', active: true, ...body }).expect(201));
const join = (m, club) => m.post(`/clubs/${club.id}/join`).expect(200);
const write = async (m, club, body = 'Sunday walk along the river, anybody?') => data(await m.post(`/clubs/${club.id}/posts`, { body }).expect(201)).post;
const feed = async (m) => data(await m.get('/clubs/feed').expect(200)).items;
const eventBody = (extra = {}) => ({ title: 'Coffee morning', about: 'Coffee and board games. Come alone or with a friend.', cityId: ahmedabad.city_id.toString(), place: 'Riverfront Cafe, Ashram Road', startsAt: inDays(3), publish: true, ...extra });
const newEvent = async (extra) => data(await admin.post('/community/events', eventBody(extra)).expect(201));
const notices = (m) => prisma.tbl_notification.findMany({ where: { user_id: m.id, category: 'community' }, orderBy: { notification_id: 'asc' } });

// ─────────────────────────────────────────────── Clubs

test('everything is off until staff switch it on', async () => {
  for (const k of ['community.clubs_enabled', 'community.feed_enabled', 'community.meetups_enabled']) await prisma.tbl_app_setting.delete({ where: { setting_key: k } });
  invalidateSettings();
  const m = await member();
  assert.equal(code(await m.get('/clubs').expect(403)), 'CLUBS_OFF');
  assert.equal(code(await m.get('/clubs/feed').expect(403)), 'CLUB_FEED_OFF');
  assert.equal(code(await m.get('/events').expect(403)), 'EVENTS_OFF');
  assert.equal(code(await m.post('/events/suggestions', { title: 'abc', about: 'abc', cityId: '1', place: 'abc', startsAt: inDays(4) }).expect(403)), 'EVENTS_OFF');
  const { features } = data(await http.get('/api/v1/config').expect(200));
  for (const k of ['clubs', 'clubFeed', 'meetups', 'eventSuggestions', 'eventTickets', 'featuredEvents']) assert.equal(features[k], false, k);
  await http.get('/api/v1/clubs').expect(401);
});

test('clubs: mine first, then what I like, then the order staff chose; never who is in one', async () => {
  const hiking = await prisma.tbl_interest_master.findUnique({ where: { name: 'Hiking' } });
  const first = await newClub({ order: 1 });
  const fits = await newClub({ order: 2, interestId: hiking.interest_id.toString(), icon: 'hiking', rules: 'Be on time.' });
  const last = await newClub({ order: 3 });
  const closed = await newClub({ active: false });
  const [a, b] = [await member({ interests: ['Hiking'] }), await member()];
  await join(a, last);
  await join(b, last);
  const list = data(await a.get('/clubs').expect(200));
  assert.deepEqual(list.items.map((c) => [c.id, c.joined, c.suggested, c.members]), [[last.id, true, false, 2], [fits.id, false, true, 0], [first.id, false, false, 0]]);
  assert.equal(list.items[1].rules, 'Be on time.');
  assert.ok(!JSON.stringify(list).includes(`"${b.id}"`), 'who is in it is not said');
  assert.equal(code(await a.get(`/clubs/${closed.id}`).expect(404)), 'CLUB_GONE');
  assert.equal(code(await a.post(`/clubs/${closed.id}/join`).expect(404)), 'CLUB_GONE');
});

test('joining twice counts once, has a limit, and can need a plan; leaving never does', async () => {
  await setting('community.clubs_join_max', 1);
  const [one, two] = [await newClub(), await newClub()];
  const a = await member();
  await join(a, one);
  assert.equal(data(await join(a, one)).members, 1);
  assert.equal(code(await a.post(`/clubs/${two.id}/join`).expect(409)), 'CLUB_LIMIT');
  await a.post(`/clubs/${one.id}/leave`, {}).expect(200);
  const free = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'free' } });
  await prisma.tbl_subscription_plan.update({ where: { plan_id: free.plan_id }, data: { entitlements: { ...free.entitlements, clubs: false } } });
  try {
    assert.equal(code(await a.post(`/clubs/${two.id}/join`).expect(403)), 'BILLING_UPGRADE_REQUIRED');
  } finally {
    await prisma.tbl_subscription_plan.update({ where: { plan_id: free.plan_id }, data: { entitlements: free.entitlements } });
  }
  await join(a, two);
});

// ─────────────────────────────────────────────── Posts

test('a post is seen by the club and nobody else, without blocks, suspended or banned members', async () => {
  const [club, other] = [await newClub(), await newClub()];
  const [a, b, outside] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' }), await member()];
  await join(a, club);
  await join(b, club);
  await join(outside, other);
  const post = await write(a, club, '  Found a lovely thali for ₹150\r\nnear the river ');
  assert.deepEqual([post.body, post.mine, post.writer.name, post.likes, post.comments], ['Found a lovely thali for ₹150\nnear the river', true, 'Asha', 0, 0]);
  const [seen] = await feed(b);
  assert.deepEqual([seen.id, seen.mine, seen.club.name, seen.writer.name, 'age' in seen.writer], [post.id, false, club.name, 'Asha', false]);
  assert.deepEqual(await feed(outside), []);
  assert.equal(code(await outside.get(`/clubs/${club.id}/posts`).expect(403)), 'CLUB_NOT_JOINED');
  assert.equal(code(await outside.post(`/clubs/${club.id}/posts`, { body: 'Hello' }).expect(403)), 'CLUB_NOT_JOINED');
  for (const r of [outside.get(`/club-posts/${post.id}`), outside.post(`/club-posts/${post.id}/like`), outside.get(`/club-posts/${post.id}/comments`), outside.post(`/club-posts/${post.id}/comments`, { body: 'Hi' })]) assert.equal(code(await r.expect(404)), 'POST_GONE');

  await b.post(`/users/${a.id}/block`).expect(200);
  assert.deepEqual(await feed(b), []);
  await write(b, club, 'Anyone for a walk?');
  assert.deepEqual(ids(await feed(a)), [post.id], 'a block works both ways');
  await b.del(`/users/${a.id}/block`).expect(200);
  for (const change of [{ suspended_until: inDays(1) }, { banned_at: new Date() }, { account_status: 'deactivated' }]) {
    const back = Object.fromEntries(Object.keys(change).map((k) => [k, k === 'account_status' ? 'active' : null]));
    await prisma.tbl_user_master.update({ where: { user_id: a.id }, data: change });
    assert.equal((await feed(b)).some((p) => p.id === post.id), false, JSON.stringify(change));
    await prisma.tbl_user_master.update({ where: { user_id: a.id }, data: back });
  }
  assert.equal((await feed(b)).length, 2);
});

test('what can’t be written: rude words, links, numbers, other apps and money requests', async () => {
  const club = await newClub();
  const a = await member();
  await join(a, club);
  const post = (body) => a.post(`/clubs/${club.id}/posts`, { body });
  assert.equal(code(await post('You are a bitch').expect(400)), 'CLUB_WORDS_NOT_ALLOWED');
  for (const body of ['See www.example.com', 'Call me on 98765 43210', 'Find me on Telegram', 'Can you send me money?']) assert.equal(code(await post(body).expect(400)), 'CLUB_CONTACT_NOT_ALLOWED', body);
  await post('').expect(400);
  await post('x'.repeat(1001)).expect(400);
  assert.deepEqual(await feed(a), []);
});

test('sending it again doesn’t post it twice; a daily limit; a new member reads first', async () => {
  await setting('community.posts_per_day', 2);
  const club = await newClub();
  const a = await member();
  await join(a, club);
  const body = { body: 'Hello everybody', clientId: 'post-00000001' };
  const first = data(await a.post(`/clubs/${club.id}/posts`, body).expect(201));
  const again = data(await a.post(`/clubs/${club.id}/posts`, body).expect(200));
  assert.deepEqual([again.post.id, again.duplicate], [first.post.id, true]);
  await write(a, club, 'Another one');
  assert.equal(code(await a.post(`/clubs/${club.id}/posts`, { body: 'A third' }).expect(429)), 'CLUB_DAILY_LIMIT');

  await setting('community.posts_after_days', 1);
  const fresh = await member();
  await join(fresh, club);
  assert.equal((await feed(fresh)).length, 2);
  assert.equal(code(await fresh.post(`/clubs/${club.id}/posts`, { body: 'Hello' }).expect(403)), 'CLUB_TOO_NEW');
  assert.equal(code(await fresh.post(`/club-posts/${first.post.id}/comments`, { body: 'Hello' }).expect(403)), 'CLUB_TOO_NEW');
  await prisma.tbl_user_master.update({ where: { user_id: fresh.id }, data: { created_date: inDays(-2) } });
  await write(fresh, club, 'Hello from me too');
});

async function upload(m, club, body = 'Look at this') {
  const { id, upload: to } = data(await m.post(`/clubs/${club.id}/posts`, { body, photo: { mimeType: 'image/jpeg', sizeBytes: jpeg.length } }).expect(201));
  assert.match(to.url, /quarantine\/clubs\//);
  files.set((await prisma.tbl_club_post.findUnique({ where: { post_id: BigInt(id) } })).quarantine_key, jpeg);
  return id;
}

test('a photo is checked first, and loses where it was taken', async () => {
  const club = await newClub();
  const [a, b] = [await member(), await member()];
  await join(a, club);
  await join(b, club);
  const id = await upload(a, club);
  assert.deepEqual(await feed(b), [], 'nobody sees it before the check');
  const { post } = data(await a.post(`/club-posts/${id}/publish`).expect(201));
  assert.deepEqual([post.width, post.height], [40, 60]);
  assert.match(post.photoUrl, /X-Amz-Signature=/);
  assert.equal(data(await a.post(`/club-posts/${id}/publish`).expect(200)).duplicate, true);
  const row = await prisma.tbl_club_post.findUnique({ where: { post_id: BigInt(id) } });
  assert.deepEqual([...files.keys()], [row.storage_key]);
  assert.equal((await sharp(files.get(row.storage_key)).metadata()).exif, undefined);
  assert.deepEqual(ids(await feed(b)), [id]);

  verdict = new Error('the check is down');
  const waits = await upload(a, club);
  assert.equal(code(await a.post(`/club-posts/${waits}/publish`).expect(409)), 'CLUB_PHOTO_NOT_CHECKED');
  verdict = { decision: 'reject', reason: 'adult' };
  assert.equal(code(await a.post(`/club-posts/${waits}/publish`).expect(400)), 'CLUB_PHOTO_REJECTED');
  assert.equal(await prisma.tbl_club_post.count({ where: { post_id: BigInt(waits) } }), 0);
  assert.equal(files.size, 1, 'the refused photo is gone');
  assert.equal(code(await b.post(`/club-posts/${id}/publish`).expect(404)), 'POST_GONE');

  env.MODERATION_PROVIDER = 'manual';
  try {
    assert.equal(code(await a.post(`/clubs/${club.id}/posts`, { photo: { mimeType: 'image/jpeg', sizeBytes: 100 } }).expect(403)), 'CLUB_PHOTOS_OFF');
    assert.equal(data(await http.get('/api/v1/config').expect(200)).limits.clubPhotos, false);
  } finally {
    env.MODERATION_PROVIDER = 'local';
  }
});

test('new posts are counted until the club is opened; pages run from new to old', async () => {
  const club = await newClub();
  const [a, b] = [await member(), await member()];
  await join(b, club);
  await join(a, club);
  const posts = [];
  for (let i = 0; i < 3; i++) posts.push(await write(a, club, `Number ${i}`));
  const mine = async (m) => data(await m.get('/clubs').expect(200)).items.find((c) => c.id === club.id).newPosts;
  assert.deepEqual([await mine(a), await mine(b)], [0, 3]);
  const page = data(await b.get(`/clubs/${club.id}/posts?limit=2`).expect(200));
  assert.deepEqual(ids(page.items), [posts[2].id, posts[1].id]);
  assert.equal(await mine(b), 0);
  const rest = data(await b.get(`/clubs/${club.id}/posts?limit=2&cursor=${page.nextCursor}`).expect(200));
  assert.deepEqual([ids(rest.items), rest.nextCursor], [[posts[0].id], null]);
});

test('a profile opens only between people who fit each other, or are matched', async () => {
  const club = await newClub();
  const [a, man, woman, friend] = [await member({ name: 'A' }), await member({ name: 'M', gender: 'man' }), await member({ name: 'W' }), await member({ name: 'F' })];
  await prisma.tbl_user_preference.update({ where: { user_id: a.id }, data: { gender_preferences: ['man'] } });
  await match(a, friend);
  for (const m of [a, man, woman, friend]) await join(m, club);
  for (const m of [man, woman, friend, a]) await write(m, club);
  const of = async (m) => Object.fromEntries((await feed(m)).map((p) => [p.writer.name, p.writer.canOpen]));
  assert.deepEqual(await of(a), { A: false, M: true, W: false, F: true });
  assert.equal((await of(woman)).A, false, 'it works both ways');
  assert.equal((await of(man)).A, true);
});

test('likes count once each, and can be taken back', async () => {
  const club = await newClub();
  const [a, b] = [await member(), await member()];
  await join(a, club);
  await join(b, club);
  const post = await write(a, club);
  for (let i = 0; i < 2; i++) assert.deepEqual(data(await b.post(`/club-posts/${post.id}/like`).expect(200)), { liked: true, likes: 1 });
  assert.deepEqual((await feed(b)).map((p) => [p.liked, p.likes]), [[true, 1]]);
  assert.deepEqual(data(await b.del(`/club-posts/${post.id}/like`).expect(200)), { liked: false, likes: 0 });
  assert.equal((await notices(a)).length, 0, 'nobody is called back for a like');
});

test('comments: the writer hears about the first in an hour, unless the club is muted, and can take one away', async () => {
  const club = await newClub();
  const [a, b, c] = [await member(), await member({ name: 'Ravi' }), await member()];
  for (const m of [a, b, c]) await join(m, club);
  const post = await write(a, club);
  const say = async (m, body, clientId) => data(await m.post(`/club-posts/${post.id}/comments`, { body, ...(clientId ? { clientId } : {}) })).comment;
  const one = await say(b, 'Count\n me in', 'comment-0001');
  assert.deepEqual([one.body, one.writer.name, one.mine, one.canDelete], ['Count me in', 'Ravi', true, true]);
  assert.equal((await say(b, 'Count me in', 'comment-0001')).id, one.id);
  const two = await say(c, 'Me too');
  await say(a, 'Great!');
  const [told, ...more] = await notices(a);
  assert.deepEqual([told.body, told.deep_link, more.length], ['Somebody commented on your post.', `zuneio://club-post/${post.id}`, 0]);
  assert.equal(code(await b.post(`/club-posts/${post.id}/comments`, { body: 'Write to me on WhatsApp' }).expect(400)), 'CLUB_CONTACT_NOT_ALLOWED');

  const page = data(await a.get(`/club-posts/${post.id}/comments?limit=2`).expect(200));
  assert.deepEqual(page.items.map((x) => [x.body, x.canDelete]), [['Great!', true], ['Me too', true]]);
  assert.deepEqual(data(await b.get(`/club-posts/${post.id}/comments?cursor=${page.nextCursor}`).expect(200)).items.map((x) => x.id), [one.id]);
  assert.equal(code(await b.del(`/club-posts/comments/${two.id}`).expect(404)), 'COMMENT_GONE');
  await a.del(`/club-posts/comments/${two.id}`).expect(200);
  await b.del(`/club-posts/comments/${one.id}`).expect(200);
  assert.equal((await feed(b))[0].comments, 1);

  await a.put(`/clubs/${club.id}/muted`, { muted: true }).expect(200);
  await redis.del(`club:told:${post.id}`);
  await say(b, 'Still on?');
  assert.equal((await notices(a)).length, 1);
});

test('taking a post down, and leaving with or without what one wrote', async () => {
  const club = await newClub();
  const [a, b] = [await member(), await member()];
  await join(a, club);
  await join(b, club);
  const [first, second] = [await write(a, club, 'One'), await write(a, club, 'Two')];
  assert.equal(code(await b.del(`/club-posts/${first.id}`).expect(404)), 'POST_GONE');
  await a.del(`/club-posts/${first.id}`).expect(200);
  await a.post(`/clubs/${club.id}/leave`, {}).expect(200);
  assert.deepEqual(ids(await feed(b)), [second.id], 'it stays unless they want it gone');
  await join(a, club);
  const theirs = await write(b, club, 'From b');
  await a.post(`/club-posts/${theirs.id}/comments`, { body: 'Nice' }).expect(201);
  await a.post(`/clubs/${club.id}/leave`, { deletePosts: true }).expect(200);
  assert.deepEqual((await feed(b)).map((p) => [p.id, p.comments]), [[theirs.id, 0]]);
});

// ─────────────────────────────────────────────── Reports and staff

test('a reported post and comment reach staff with a copy, can be taken down, and come back after an appeal', async () => {
  const club = await newClub();
  const [a, b, outside] = [await member(), await member(), await member()];
  await join(a, club);
  await join(b, club);
  const id = await upload(a, club, 'Not a nice photo');
  await a.post(`/club-posts/${id}/publish`).expect(201);
  const comment = data(await a.post(`/club-posts/${id}/comments`, { body: 'And not a nice comment' }).expect(201)).comment;
  const { reason_code: reasonCode } = await prisma.tbl_report_reason_master.findFirst({ where: { is_activated: true, priority: { gt: 0 } } });
  const report = (m, contentType, contentRef) => m.post('/reports', { reportedUserId: a.id.toString(), contentType, contentRef, reasonCode });
  assert.equal(code(await report(outside, 'post', id).expect(404)), 'POST_GONE');
  assert.equal(code(await report(b, 'post', 'nothing').expect(400)), 'SAFE_INVALID_CONTENT');
  await report(b, 'post', id).expect(201);
  await report(b, 'comment', comment.id).expect(201);
  const reports = await prisma.tbl_user_report.findMany({ where: { reported_user_id: a.id }, orderBy: { report_id: 'asc' } });
  assert.equal(reports[0].case_id, reports[1].case_id);
  const copies = reports.map((r) => JSON.parse(openText(r.evidence_enc, evidenceContext(r.reference_code)))[0]);
  assert.deepEqual(copies.map((c) => c.text), [`[Post in ${club.name}] Not a nice photo`, `[Comment in ${club.name}] And not a nice comment`]);
  assert.ok(files.has(copies[0].media.key));

  const kase = `/moderation/cases/${reports[0].case_id}`;
  const seen = data(await admin.get(kase).expect(200)).subject.club;
  assert.deepEqual([ids(seen.posts), ids(seen.comments)], [[id], [comment.id]]);
  await admin.post(`${kase}/action`, { decision: 'content_removal', reasonCode, postIds: [id], commentIds: [comment.id] }).expect(200);
  assert.deepEqual(await feed(b), []);
  assert.equal(code(await a.del(`/club-posts/${id}`).expect(404)), 'POST_GONE');
  assert.equal(data(await admin.get('/community/posts?status=removed').expect(200)).items[0].id, id);

  const action = await prisma.tbl_enforcement_action.findFirst({ where: { user_id: a.id } });
  await a.post('/moderation/appeals', { actionId: action.action_id.toString(), statement: 'This was a photo of my dinner, honestly.' }).expect(201);
  const appeal = await prisma.tbl_moderation_appeal.findFirst({ where: { action_id: action.action_id } });
  const other = await staff();
  await other.post(`/appeals/${appeal.appeal_id}/decision`, { decision: 'overturn', notes: 'It was a dinner.' }).expect(200);
  assert.deepEqual((await feed(b)).map((p) => [p.id, p.comments]), [[id, 1]]);
});

test('staff look through posts and comments; each page belongs to a role', async () => {
  const club = await newClub();
  const a = await member({ name: 'Asha' });
  await join(a, club);
  const post = await write(a, club, 'Morning walk');
  await a.post(`/club-posts/${post.id}/comments`, { body: 'Bring water' }).expect(201);
  const posts = data(await admin.get(`/community/posts?clubId=${club.id}`).expect(200));
  assert.deepEqual(posts.items.map((p) => [p.body, p.writer.name, p.club, p.comments]), [['Morning walk', 'Asha', club.name, 1]]);
  const comments = data(await admin.get('/community/posts?kind=comments').expect(200));
  assert.deepEqual(comments.items.map((c) => [c.body, c.under]), [['Bring water', 'Morning walk']]);
  const moderator = await staff('moderator');
  await moderator.get('/community/posts').expect(200);
  await moderator.get('/community/clubs').expect(403);
  await moderator.get('/community/events').expect(403);
  const support = await staff('support_agent');
  await support.get('/community/posts').expect(403);
});

test('a club: one name each, and one that members wrote in is switched off, not deleted', async () => {
  const club = await newClub();
  assert.equal(code(await admin.post('/community/clubs', { name: club.name, about: 'The same name again' }).expect(409)), 'CLUB_NAME_TAKEN');
  await admin.post('/community/clubs', { name: 'Odd icon', about: 'Has an icon that is not there', icon: 'nope' }).expect(400);
  const a = await member();
  await join(a, club);
  await write(a, club);
  assert.equal(code(await admin.del(`/community/clubs/${club.id}`).expect(409)), 'CLUB_IN_USE');
  const empty = await newClub();
  await admin.del(`/community/clubs/${empty.id}`).expect(200);
  await admin.patch(`/community/clubs/${club.id}`, { active: false }).expect(200);
  assert.deepEqual(await feed(a), []);
  await admin.patch(`/community/clubs/${club.id}`, { active: true }).expect(200);
  assert.equal((await feed(a)).length, 1, 'what was written comes back with it');
});

// ─────────────────────────────────────────────── Events

test('events in my city first, soonest first; drafts and past ones are not shown', async () => {
  const later = await newEvent({ title: 'Later', startsAt: inDays(5) });
  const soon = await newEvent({ title: 'Soon', startsAt: inDays(2) });
  const away = await newEvent({ title: 'In Pune', cityId: pune.city_id.toString() });
  await newEvent({ title: 'A draft', publish: false });
  const over = await newEvent({ title: 'Over' });
  await prisma.tbl_event.update({ where: { event_id: BigInt(over.id) }, data: { starts_at: inDays(-1) } });
  const m = await member();
  const list = data(await m.get('/events').expect(200));
  assert.deepEqual([ids(list.items), list.cityId, list.myCityId], [[soon.id, later.id], ahmedabad.city_id.toString(), ahmedabad.city_id.toString()]);
  assert.deepEqual(list.cities.map((c) => [c.name, c.events]), [[ahmedabad.name, 2], [pune.name, 1]]);
  assert.deepEqual(ids(data(await m.get(`/events?city=${pune.city_id}`).expect(200)).items), [away.id]);
  const page = data(await m.get('/events?city=all&limit=2').expect(200));
  assert.deepEqual(ids(page.items), [soon.id, away.id]);
  assert.deepEqual(ids(data(await m.get(`/events?city=all&limit=2&cursor=${page.nextCursor}`).expect(200)).items), [later.id]);
});

test('the last place goes to one person; how many are coming is shown, never who', async () => {
  const e = await newEvent({ capacity: 2 });
  const people = [await member(), await member(), await member()];
  const answers = await Promise.all(people.map((m) => m.post(`/events/${e.id}/going`)));
  assert.deepEqual(answers.map((r) => r.status).sort(), [200, 200, 409]);
  assert.equal(code(answers.find((r) => r.status === 409)), 'EVENT_FULL');
  const inside = people[answers.findIndex((r) => r.status === 200)];
  const seen = data(await inside.get(`/events/${e.id}`).expect(200));
  assert.deepEqual([seen.going, seen.full, seen.imGoing], [2, true, true]);
  assert.ok(!people.some((p) => JSON.stringify(seen).includes(`"${p.id}"`)));
  await inside.post(`/events/${e.id}/going`).expect(200);
  await inside.del(`/events/${e.id}/going`).expect(200);
  await people[answers.findIndex((r) => r.status === 409)].post(`/events/${e.id}/going`).expect(200);
  await admin.patch(`/community/events/${e.id}`, { capacity: null }).expect(200);
  await (await member()).post(`/events/${e.id}/going`).expect(200);
  assert.equal(code(await admin.patch(`/community/events/${e.id}`, { capacity: 2 }).expect(409)), 'EVENT_CAPACITY');
});

test('going can need a plan; one that started is closed', async () => {
  const e = await newEvent();
  const m = await member();
  const free = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'free' } });
  await prisma.tbl_subscription_plan.update({ where: { plan_id: free.plan_id }, data: { entitlements: { ...free.entitlements, meetups: false } } });
  try {
    assert.equal(code(await m.post(`/events/${e.id}/going`).expect(403)), 'BILLING_UPGRADE_REQUIRED');
    await m.get(`/events/${e.id}`).expect(200);
  } finally {
    await prisma.tbl_subscription_plan.update({ where: { plan_id: free.plan_id }, data: { entitlements: free.entitlements } });
  }
  await prisma.tbl_event.update({ where: { event_id: BigInt(e.id) }, data: { starts_at: new Date(Date.now() - HOUR) } });
  assert.equal(code(await m.post(`/events/${e.id}/going`).expect(409)), 'EVENT_STARTED');
});

test('the top of the list is labelled, and says when it was paid for', async () => {
  const plain = await newEvent({ startsAt: inDays(1) });
  const chosen = await newEvent({ featuredFrom: inDays(-1), featuredUntil: inDays(2) });
  const paid = await newEvent({ featuredFrom: inDays(-1), featuredUntil: inDays(2), sponsored: true, startsAt: inDays(4) });
  await newEvent({ featuredFrom: inDays(1), featuredUntil: inDays(2), startsAt: inDays(4) });
  const m = await member();
  const list = data(await m.get('/events').expect(200));
  assert.deepEqual(list.featured.map((e) => [e.id, e.label]), [[chosen.id, 'Featured'], [paid.id, 'Sponsored']]);
  assert.equal(list.items.find((e) => e.id === plain.id).label, null);
  await setting('community.featured_enabled', 0);
  const off = data(await m.get('/events').expect(200));
  assert.deepEqual([off.featured, off.items.some((e) => e.label)], [[], false]);
});

test('an organiser’s own tickets: their name is needed, and one switch hides them all', async () => {
  for (const extra of [{ ticketUrl: 'https://tickets.example/1' }, { ticketUrl: 'http://tickets.example/1', organiser: 'Club X' }, { ticketUrl: 'not a page', organiser: 'Club X' }]) await admin.post('/community/events', eventBody(extra)).expect(400);
  const e = await newEvent({ ticketUrl: 'https://tickets.example/1', organiser: 'Club X', price: '₹499' });
  const m = await member();
  assert.deepEqual(data(await m.get('/events').expect(200)).items.map((x) => [x.organiser, x.ticketUrl, x.price]), [['Club X', 'https://tickets.example/1', '₹499']]);
  await m.post(`/events/${e.id}/going`).expect(200);
  await setting('community.tickets_enabled', 0);
  assert.deepEqual(data(await m.get('/events').expect(200)).items, []);
  await m.get(`/events/${e.id}`).expect(200); // somebody going can still look up the time and place
  assert.equal(code(await (await member()).get(`/events/${e.id}`).expect(404)), 'EVENT_GONE');
});

test('people who are coming hear about a new time, a cancellation, and get one reminder', async () => {
  const e = await newEvent();
  const [a, b] = [await member(), await member()];
  await a.post(`/events/${e.id}/going`).expect(200);
  await admin.patch(`/community/events/${e.id}`, { about: 'The same evening, described a little better.' }).expect(200);
  assert.equal((await notices(a)).length, 0);
  await admin.patch(`/community/events/${e.id}`, { startsAt: new Date(Date.now() + 2 * HOUR) }).expect(200);
  assert.deepEqual((await notices(a)).map((n) => n.title), ['An event has changed']);
  await b.post(`/events/${e.id}/going`).expect(200);
  await handlers['dates.sweep']({});
  await handlers['dates.sweep']({});
  assert.deepEqual((await notices(a)).map((n) => n.title), ['An event has changed', 'Your event is coming up']);
  assert.equal((await notices(b)).length, 0, 'b said yes two hours before and needs no reminder');

  assert.deepEqual(data(await admin.post(`/community/events/${e.id}/cancel`).expect(200)), { cancelled: true, told: 2 });
  assert.equal((await notices(b)).at(-1).title, 'An event is called off');
  assert.deepEqual(data(await a.get('/events').expect(200)).items, []);
  assert.deepEqual(data(await a.get('/events/mine').expect(200)).going.map((x) => [x.id, x.status]), [[e.id, 'cancelled']]);
  assert.equal(code(await a.post(`/events/${e.id}/going`).expect(409)), 'EVENT_CANCELLED');
  assert.equal(code(await admin.patch(`/community/events/${e.id}`, { title: 'Back on' }).expect(409)), 'EVENT_CLOSED');
});

test('a suggestion is seen by staff only, until they approve it; its writer is never named', async () => {
  const m = await member();
  const idea = (extra = {}) => ({ title: 'Kite evening', about: 'Flying kites together at sunset', cityId: ahmedabad.city_id.toString(), place: 'Riverfront park', startsAt: inDays(10), ...extra });
  assert.equal(code(await m.post('/events/suggestions', idea({ startsAt: inDays(1) })).expect(400)), 'EVENT_TOO_SOON');
  await m.post('/events/suggestions', idea({ cityId: '999999999' })).expect(400);
  await m.post('/events/suggestions', idea({ title: 'For bitches' })).expect(400);
  const one = data(await m.post('/events/suggestions', idea()).expect(201));
  const two = data(await m.post('/events/suggestions', idea({ title: 'Another' })).expect(201));
  const three = data(await m.post('/events/suggestions', idea({ title: 'A third' })).expect(201));
  assert.equal(code(await m.post('/events/suggestions', idea()).expect(429)), 'EVENT_SUGGEST_LIMIT');
  assert.equal(one.status, 'waiting');
  assert.deepEqual(data(await m.get('/events').expect(200)).items, []);
  await m.del(`/events/suggestions/${three.id}`).expect(200);

  const waiting = data(await admin.get('/community/events?view=suggested').expect(200));
  assert.deepEqual([waiting.waiting, ids(waiting.items), waiting.items[0].suggestedBy], [2, [one.id, two.id], m.id.toString()]);
  await admin.patch(`/community/events/${one.id}`, { capacity: 30, publish: true }).expect(200);
  await admin.post(`/community/events/${two.id}/decline`, { note: 'That place is closed in the evening.' }).expect(200);
  assert.equal(code(await m.del(`/events/suggestions/${one.id}`).expect(404)), 'EVENT_GONE', 'it belongs to everybody now');
  const shown = data(await (await member()).get('/events').expect(200));
  assert.deepEqual(ids(shown.items), [one.id]);
  assert.ok(!JSON.stringify(shown).includes(m.id.toString()) && !JSON.stringify(shown).includes('uggestedBy'));
  assert.deepEqual(data(await m.get('/events/mine').expect(200)).suggestions.map((s) => [s.status, s.note]), [['declined', 'That place is closed in the evening.'], ['approved', null]]);
  assert.equal((await notices(m)).at(-1).title, 'About your event idea');
});

test('an event can’t be half right', async () => {
  const bad = [{ startsAt: inDays(-1) }, { endsAt: inDays(2) }, { featuredFrom: inDays(1) }, { featuredFrom: inDays(2), featuredUntil: inDays(1) }, { cityId: '999999999' }, { clubId: '999999999' }, { capacity: 1 }];
  for (const extra of bad) await admin.post('/community/events', eventBody(extra)).expect(400);
  const draft = await newEvent({ publish: false, startsAt: inDays(1), endsAt: inDays(2) });
  await admin.patch(`/community/events/${draft.id}`, { startsAt: inDays(3) }).expect(400);
  await admin.patch(`/community/events/${draft.id}`, { startsAt: inDays(3), endsAt: null, publish: true }).expect(200);
  assert.equal(code(await admin.patch(`/community/events/${draft.id}`, { publish: false }).expect(409)), 'EVENT_LIVE');
  const other = await newEvent({ publish: false });
  assert.deepEqual(data(await admin.post(`/community/events/${other.id}/cancel`).expect(200)), { deleted: true });
});

// ─────────────────────────────────────────────── Over time

test('the sweeps delete what is no longer needed', async () => {
  const club = await newClub();
  const a = await member();
  await join(a, club);
  const unfinished = await upload(a, club);
  const removed = await write(a, club, 'Taken down long ago');
  const kept = await write(a, club, 'Taken down yesterday');
  await prisma.tbl_club_post.update({ where: { post_id: BigInt(unfinished) }, data: { created_date: inDays(-2) } });
  await prisma.tbl_club_post.update({ where: { post_id: BigInt(removed.id) }, data: { status: 'removed', removed_at: inDays(-61) } });
  await prisma.tbl_club_post.update({ where: { post_id: BigInt(kept.id) }, data: { status: 'removed', removed_at: inDays(-1) } });
  const e = await newEvent();
  await a.post(`/events/${e.id}/going`).expect(200);
  await prisma.tbl_event.update({ where: { event_id: BigInt(e.id) }, data: { starts_at: inDays(-31) } });
  await handlers['visits.sweep']({});
  assert.deepEqual((await prisma.tbl_club_post.findMany()).map((p) => p.post_id.toString()), [kept.id]);
  assert.equal(files.size, 0);
  assert.equal(await prisma.tbl_event_guest.count(), 0);
  assert.equal(await prisma.tbl_event.count(), 1, 'the event itself stays for staff');
});

test('a member’s copy of their data has all of it, and deleting the account takes it away', async () => {
  const club = await newClub();
  const [a, b] = [await member(), await member()];
  await join(a, club);
  await join(b, club);
  const id = await upload(a, club, 'My photo');
  await a.post(`/club-posts/${id}/publish`).expect(201);
  const theirs = await write(b, club, 'From b');
  await a.post(`/club-posts/${theirs.id}/comments`, { body: 'Nice' }).expect(201);
  await a.post(`/club-posts/${theirs.id}/like`).expect(200);
  const e = await newEvent();
  await a.post(`/events/${e.id}/going`).expect(200);
  const idea = data(await a.post('/events/suggestions', { title: 'Kites', about: 'Flying kites together', cityId: ahmedabad.city_id.toString(), place: 'Park', startsAt: inDays(5) }).expect(201));
  const mine = (await collectPersonalData(a.id)).clubsAndEvents;
  assert.deepEqual([mine.clubs[0].club, mine.posts[0].text, mine.posts[0].withPhoto, mine.comments[0].text, mine.postsLiked.length, mine.eventsGoing[0].event, mine.eventsSuggested[0].title], [club.name, 'My photo', true, 'Nice', 1, 'Coffee morning', 'Kites']);

  await admin.patch(`/community/events/${idea.id}`, { publish: true }).expect(200);
  const request = await prisma.tbl_user_deletion_request.create({ data: { user_id: a.id, previous_status: 'active', due_at: new Date(Date.now() - 1000) } });
  assert.equal(await completeDeletion(request.request_id), true);
  assert.equal(files.size, 0);
  assert.deepEqual((await feed(b)).map((p) => [p.id, p.likes, p.comments]), [[theirs.id, 0, 0]]);
  assert.equal(await prisma.tbl_club_member.count({ where: { user_id: a.id } }), 0);
  assert.equal(await prisma.tbl_event_guest.count({ where: { user_id: a.id } }), 0);
  assert.equal((await prisma.tbl_event.findUnique({ where: { event_id: BigInt(idea.id) } })).suggested_by, null);
});

test('the app is told what is on, and staff see totals', async () => {
  const features = async () => data(await http.get('/api/v1/config').expect(200)).features;
  assert.equal((await features()).clubs, false, 'no club is open yet');
  const club = await newClub();
  const a = await member();
  await join(a, club);
  await write(a, club);
  const on = await features();
  for (const k of ['clubs', 'clubFeed', 'meetups', 'eventSuggestions', 'eventTickets', 'featuredEvents']) assert.equal(on[k], true, k);
  await setting('community.clubs_enabled', 0);
  assert.equal((await features()).clubFeed, false);
  const rows = data(await admin.get('/extras/overview').expect(200)).items;
  const of = (key) => rows.find((r) => r.key === key);
  assert.deepEqual(of('clubs').usage.map((u) => [u.label, u.value]), [['Clubs open', 1], ['Members in one', 1]]);
  assert.equal(of('clubFeed').usage[0].value, 1);
  assert.deepEqual([of('meetups').ready, of('eventSuggestions').usage[0].value], [true, 0]);
});
