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
const data = (r) => r.body.data;
const code = (r) => r.body.error.code;

/** Stands in for the bucket, so what is stored and removed can be looked at. */
const files = new Map();
const real = { read: storage.read, write: storage.write, remove: storage.remove, checkImage: moderationProvider.checkImage, provider: env.MODERATION_PROVIDER };
let verdict;
let jpeg;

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
  // A photo lying on its side, with where it was taken written in it.
  jpeg = await sharp({ create: { width: 60, height: 40, channels: 3, background: '#c36' } }).withExif({ IFD0: { Make: 'Phone' }, IFD3: { GPSLatitude: '23/1 1/1 0/1', GPSLatitudeRef: 'N' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
});
after(async () => {
  Object.assign(storage, { read: real.read, write: real.write, remove: real.remove });
  moderationProvider.checkImage = real.checkImage;
  env.MODERATION_PROVIDER = real.provider;
  await prisma.tbl_app_setting.deleteMany({ where: { setting_key: { startsWith: 'stories.' } } });
});
beforeEach(async () => {
  await clearLimits();
  const keys = await redis.keys('msg:block:*');
  if (keys.length) await redis.del(keys);
  verdict = { decision: 'approve', reason: null };
  files.clear();
  await prisma.tbl_story.deleteMany();
  for (const [k, v] of Object.entries({ 'stories.enabled': 1, 'stories.hours': 24, 'stories.per_day': 10, 'stories.caption_max': 120 })) await setting(k, v);
});

async function upload(m, photo = jpeg) {
  const { id, upload: to } = data(await m.post('/stories', { mimeType: 'image/jpeg', sizeBytes: photo.length }).expect(201));
  assert.match(to.url, /quarantine\/stories\//);
  const row = await prisma.tbl_story.findUnique({ where: { story_id: BigInt(id) } });
  files.set(row.quarantine_key, photo);
  return id;
}
const publish = (m, id, caption) => m.post(`/stories/${id}/publish`, caption === undefined ? {} : { caption });
async function share(m, caption) {
  const { story } = data(await publish(m, await upload(m), caption).expect(201));
  return story;
}
const list = async (m) => data(await m.get('/stories').expect(200));

test('a story reaches matches and nobody else, upright and without where it was taken', async () => {
  const [a, b, stranger] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' }), await member()];
  await match(a, b);
  const story = await share(a, '  Monsoon\n walk ');
  assert.deepEqual([story.caption, story.width, story.height, story.views], ['Monsoon walk', 40, 60, 0]);
  assert.equal(new Date(story.expiresAt) - new Date(story.createdAt), 24 * HOUR);

  const row = await prisma.tbl_story.findUnique({ where: { story_id: BigInt(story.id) } });
  assert.ok(!row.caption_enc.includes('Monsoon'), 'the words are stored encrypted');
  assert.deepEqual([...files.keys()], [row.storage_key], 'the upload is gone, the checked copy is kept');
  assert.equal((await sharp(files.get(row.storage_key)).metadata()).exif, undefined);

  const theirs = await list(b);
  assert.deepEqual(theirs.mine, []);
  assert.deepEqual(theirs.people.map((p) => [p.name, p.unseen, p.items.map((i) => [i.id, i.caption, i.seen])]), [['Asha', 1, [[story.id, 'Monsoon walk', false]]]]);
  assert.match(theirs.people[0].items[0].photoUrl, /X-Amz-Signature=/);
  assert.equal('views' in theirs.people[0].items[0], false, 'how many looked is for its owner');
  assert.deepEqual((await list(a)).mine.map((x) => x.id), [story.id]);
  assert.deepEqual((await list(a)).people, []);
  assert.deepEqual((await list(stranger)).people, []);
  for (const path of ['seen', 'reply']) assert.equal(code(await stranger.post(`/stories/${story.id}/${path}`, path === 'reply' ? { body: 'Hi' } : {}).expect(404)), 'STORY_GONE');
  await http.get('/api/v1/stories').expect(401);
});

test('order: something new first, then the newest; each person’s run from oldest to newest', async () => {
  const [me, a, b, c] = [await member(), await member({ name: 'A' }), await member({ name: 'B' }), await member({ name: 'C' })];
  for (const m of [a, b, c]) await match(me, m);
  const first = await share(a);
  const second = await share(a);
  await share(b);
  const last = await share(c);
  await me.post(`/stories/${last.id}/seen`).expect(200);
  await me.post(`/stories/${first.id}/seen`).expect(200);
  await me.post(`/stories/${first.id}/seen`).expect(200);
  const { people } = await list(me);
  assert.deepEqual(people.map((p) => [p.name, p.unseen]), [['B', 1], ['A', 1], ['C', 0]]);
  assert.deepEqual(people[1].items.map((i) => [i.id, i.seen]), [[first.id, true], [second.id, false]]);
});

test('the owner sees who looked; others don’t, and someone unmatched is not listed', async () => {
  const [a, b, d] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' }), await member({ name: 'Dev' })];
  await match(a, b);
  const withD = await match(a, d);
  const story = await share(a);
  for (const m of [b, d]) await m.post(`/stories/${story.id}/seen`).expect(200);
  assert.equal((await list(a)).mine[0].views, 2);
  assert.deepEqual(data(await a.get(`/stories/${story.id}/views`).expect(200)).items.map((v) => v.name).sort(), ['Dev', 'Ravi']);
  await b.get(`/stories/${story.id}/views`).expect(404);

  await prisma.tbl_match_master.update({ where: { match_id: withD.matchId }, data: { status: 'unmatched' } });
  assert.deepEqual((await list(d)).people, [], 'ending the match ends the stories');
  await d.post(`/stories/${story.id}/seen`).expect(404);
  const views = data(await a.get(`/stories/${story.id}/views`).expect(200));
  assert.deepEqual([views.total, views.items.map((v) => v.name)], [1, ['Ravi']]);
  assert.equal((await list(a)).mine[0].views, 1);
});

test('blocked, suspended, banned and finished: gone from the row', async () => {
  const [me, a, b, c, d] = [await member(), await member({ name: 'A' }), await member({ name: 'B' }), await member({ name: 'C' }), await member({ name: 'D' })];
  for (const m of [a, b, c, d]) {
    await match(me, m);
    await share(m);
  }
  assert.equal((await list(me)).people.length, 4);
  await a.post(`/users/${me.id}/block`).expect(200);
  await prisma.tbl_user_master.update({ where: { user_id: b.id }, data: { suspended_until: new Date(Date.now() + HOUR) } });
  await prisma.tbl_user_master.update({ where: { user_id: c.id }, data: { banned_at: new Date() } });
  await prisma.tbl_story.updateMany({ where: { user_id: d.id }, data: { expires_at: new Date(Date.now() - 1000) } });
  assert.deepEqual((await list(me)).people, []);
});

test('only photos that pass the check go up', async () => {
  const a = await member();
  const refused = async (id, status = 400) => code(await publish(a, id).expect(status));
  verdict = { decision: 'review', reason: 'nudity_or_sexual' };
  const id = await upload(a);
  assert.equal(await refused(id), 'STORY_PHOTO_REJECTED');
  assert.equal(files.size, 0);
  assert.equal(await refused(id, 404), 'STORY_GONE');
  verdict = { decision: 'review', labels: {} };
  assert.equal(await refused(await upload(a)), 'STORY_PHOTO_REJECTED', 'nothing checked it');
  verdict = new Error('the checker is down');
  const later = await upload(a);
  assert.equal(await refused(later, 409), 'STORY_NOT_CHECKED');
  verdict = { decision: 'review', reason: 'not_a_real_photo' };
  await publish(a, later).expect(201);

  verdict = { decision: 'approve', reason: null };
  assert.equal(await refused(await upload(a, Buffer.from('this is not a picture'))), 'STORY_PHOTO_REJECTED');
  const { id: never } = data(await a.post('/stories', { mimeType: 'image/jpeg', sizeBytes: 10 }).expect(201));
  assert.equal(await refused(never), 'MEDIA_NOT_UPLOADED');
  assert.equal(code(await a.post('/stories', { mimeType: 'video/mp4', sizeBytes: 10 }).expect(400)), 'MEDIA_TYPE_NOT_ALLOWED');
  assert.equal(code(await a.post('/stories', { mimeType: 'image/jpeg', sizeBytes: 1_000_000_000 }).expect(400)), 'MEDIA_TOO_LARGE');
});

test('words, the daily limit, sharing the same one twice, and someone else’s upload', async () => {
  const [a, b] = [await member(), await member()];
  const id = await upload(a);
  assert.equal(code(await publish(a, id, 'what a fucking day').expect(400)), 'STORY_WORDS_NOT_ALLOWED');
  assert.equal(code(await publish(a, id, 'x'.repeat(121)).expect(400)), 'VALIDATION_FAILED');
  await publish(b, id).expect(404);
  // Two taps at once.
  const both = await Promise.all([publish(a, id, 'Hello'), publish(a, id, 'Hello')]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 201]);
  assert.equal(files.size, 1, 'one copy of the photo');
  assert.equal(data(await publish(a, id).expect(200)).duplicate, true);

  await clearLimits();
  await setting('stories.per_day', 1);
  await publish(a, await upload(a)).expect(201);
  assert.equal(code(await publish(a, await upload(a)).expect(429)), 'STORY_DAILY_LIMIT');
});

test('sharing can need a plan; looking, answering and taking down never do', async () => {
  const [a, b] = [await member({ name: 'Asha' }), await member()];
  await match(a, b);
  const story = await share(a);
  const free = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'free' } });
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: { ...free.entitlements, stories: false } } });
  try {
    assert.equal(code(await a.post('/stories', { mimeType: 'image/jpeg', sizeBytes: 10 }).expect(403)), 'BILLING_UPGRADE_REQUIRED');
    assert.equal((await list(b)).people.length, 1);
    await b.post(`/stories/${story.id}/seen`).expect(200);
    await b.post(`/stories/${story.id}/reply`, { body: 'Lovely' }).expect(201);
    await a.del(`/stories/${story.id}`).expect(200);
  } finally {
    await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: free.entitlements } });
  }
});

test('an answer is a message in their chat, and shows what it answers until the story is over', async () => {
  const [a, b] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' })];
  const c = await match(a, b);
  const story = await share(a, 'Monsoon walk');
  const body = { body: 'Where is this?', clientMessageId: 'story-reply-1' };
  const sent = data(await b.post(`/stories/${story.id}/reply`, body).expect(201));
  assert.deepEqual([sent.message.body, sent.message.kind, sent.message.story.mine, sent.message.gif], ['Where is this?', 'text', false, null]);
  assert.equal(data(await b.post(`/stories/${story.id}/reply`, body).expect(200)).duplicate, true);
  assert.equal(code(await b.post(`/stories/${story.id}/reply`, { body: '  ' }).expect(400)), 'MSG_EMPTY');
  assert.equal(code(await a.post(`/stories/${story.id}/reply`, { body: 'To myself' }).expect(404)), 'STORY_GONE');

  const seen = async () => data(await a.get(`/conversations/${c.conversationId}/messages`).expect(200)).items;
  const [m] = await seen();
  assert.equal(m.story.mine, true);
  assert.match(m.story.photoUrl, /X-Amz-Signature=/);
  const row = await prisma.tbl_message.findFirst({ where: { conversation_id: c.conversationId } });
  await prisma.tbl_message.update({ where: { message_id: row.message_id }, data: { gif: { story: { ...row.gif.story, expiresAt: new Date(Date.now() - 1000).toISOString() } } } });
  assert.deepEqual((await seen())[0].story, { mine: true, photoUrl: null });
  await a.del(`/conversations/${c.conversationId}/messages/${row.message_id}?for=me`).expect(200);

  await prisma.tbl_story.updateMany({ data: { expires_at: new Date(Date.now() - 1000) } });
  assert.equal(code(await b.post(`/stories/${story.id}/reply`, { body: 'Too late' }).expect(404)), 'STORY_GONE');
});

test('taking one down removes the photo at once, also with stories switched off', async () => {
  const [a, b] = [await member(), await member()];
  await match(a, b);
  const story = await share(a);
  await b.del(`/stories/${story.id}`).expect(404);
  await setting('stories.enabled', 0);
  for (const call of [a.get('/stories'), a.post('/stories', { mimeType: 'image/jpeg', sizeBytes: 10 }), b.post(`/stories/${story.id}/seen`)]) assert.equal(code(await call.expect(403)), 'STORIES_OFF');
  await a.del(`/stories/${story.id}`).expect(200);
  assert.equal(files.size, 0);
  assert.equal(await prisma.tbl_story.count(), 0);
});

test('the sweep deletes what is over or was never shared, and tries again when a file won’t go', async () => {
  const a = await member();
  const [over, up] = [await share(a), await share(a)];
  const waiting = await upload(a);
  const forgotten = await upload(a);
  await prisma.tbl_story.update({ where: { story_id: BigInt(over.id) }, data: { expires_at: new Date(Date.now() - 1000) } });
  await prisma.tbl_story.update({ where: { story_id: BigInt(forgotten) }, data: { created_date: new Date(Date.now() - 25 * HOUR) } });
  const remove = storage.remove;
  storage.remove = async () => {
    throw new Error('storage is away');
  };
  assert.equal((await handlers['stories.sweep']({})).stories, 0);
  storage.remove = remove;
  assert.equal((await handlers['stories.sweep']({})).stories, 2);
  assert.deepEqual((await prisma.tbl_story.findMany({ orderBy: { story_id: 'asc' } })).map((s) => s.story_id.toString()), [up.id, waiting]);
  assert.equal(files.size, 2);
});

test('a reported story is copied for staff, who can take it down', async () => {
  const [a, b, stranger] = [await member({ name: 'Asha' }), await member(), await member()];
  const c = await match(a, b);
  const [story, other] = [await share(a, 'Call me on this'), await share(a, 'Private')];
  const report = (m, id = story.id) => m.post('/reports', { reportedUserId: String(a.id), contentType: 'story', contentRef: id, reasonCode: 'harassment' });
  await report(stranger).expect(404);
  // Ending the match first doesn't stop a report.
  await prisma.tbl_match_master.update({ where: { match_id: c.matchId }, data: { status: 'unmatched' } });
  const { referenceCode } = data(await report(b).expect(201));
  const row = await prisma.tbl_user_report.findUnique({ where: { reference_code: referenceCode } });
  const [entry] = JSON.parse(openText(row.evidence_enc, evidenceContext(referenceCode)));
  assert.deepEqual([entry.from, entry.reported, entry.text, entry.media.kind], ['reported', true, '[Story] Call me on this', 'photo']);
  assert.ok(files.has(entry.media.key));

  const admin = await staff();
  const kase = data(await admin.get(`/moderation/cases/${row.case_id}`).expect(200));
  assert.deepEqual(kase.subject.stories.map((s) => [s.id, s.caption]), [[story.id, 'Call me on this']], 'not the one nobody reported');
  assert.match(kase.reports[0].evidence[0].media.url, /X-Amz-Signature=/);
  await admin.post(`/moderation/cases/${row.case_id}/action`, { decision: 'content_removal', reasonCode: 'harassment', storyIds: [story.id] }).expect(200);
  assert.deepEqual((await list(a)).mine.map((s) => s.id), [other.id]);
  await handlers['stories.sweep']({});
  assert.ok(files.has(entry.media.key), 'the copy in the report stays');
  assert.deepEqual(data(await admin.get(`/moderation/cases/${row.case_id}`).expect(200)).subject.stories, []);
});

test('the same story reported twice counts once; another one is new evidence in the same case', async () => {
  const [a, b] = [await member(), await member()];
  await match(a, b);
  const [one, two] = [await share(a, 'One'), await share(a, 'Two')];
  const report = async (contentRef, contentType = 'story') => data(await b.post('/reports', { reportedUserId: String(a.id), contentType, ...(contentRef ? { contentRef } : {}), reasonCode: 'harassment' }).expect(201));
  const first = await report(one.id);
  assert.equal((await report(one.id)).referenceCode, first.referenceCode);
  const second = await report(two.id);
  assert.notEqual(second.referenceCode, first.referenceCode);
  // Their profile as a whole adds nothing to a case that is already open.
  assert.deepEqual([(await report(null, 'profile')).merged, (await report(null, 'profile')).duplicate], [true, true]);
  const rows = await prisma.tbl_user_report.findMany({ where: { reported_user_id: a.id }, orderBy: { report_id: 'asc' } });
  assert.deepEqual(rows.map((r) => r.content_ref), [one.id, two.id]);
  assert.equal(rows[0].case_id, rows[1].case_id);
});

test('export lists it, and deleting an account removes it with its photo and what they looked at', async () => {
  const [a, b] = [await member(), await member()];
  await match(a, b);
  await share(a, 'Monsoon walk');
  const theirs = await share(b);
  await a.post(`/stories/${theirs.id}/seen`).expect(200);
  assert.deepEqual((await collectPersonalData(a.id)).stories.map((s) => s.words), ['Monsoon walk']);
  const request = await prisma.tbl_user_deletion_request.create({ data: { user_id: a.id, previous_status: 'active', due_at: new Date(Date.now() - 60_000) } });
  assert.equal(await completeDeletion(request.request_id), true);
  assert.deepEqual((await prisma.tbl_story.findMany()).map((s) => s.user_id), [b.id]);
  assert.equal(files.size, 1);
  assert.equal(await prisma.tbl_story_view.count(), 0);
});

test('the app is told, and staff see the totals', async () => {
  const config = async () => data(await http.get('/api/v1/config').expect(200));
  assert.equal((await config()).features.stories, true);
  assert.deepEqual([(await config()).limits.storyHours, (await config()).limits.storyCaptionMax], [24, 120]);
  const admin = await staff();
  const row = async () => data(await admin.get('/extras/overview').expect(200)).items.find((i) => i.key === 'stories');
  await share(await member());
  assert.deepEqual([(await row()).enabled, (await row()).note, (await row()).usage.map((u) => [u.label, u.value])], [true, null, [['Up now', 1], ['Members with one', 1], ['Times opened', 0]]]);
  env.MODERATION_PROVIDER = 'manual';
  assert.equal((await config()).features.stories, false);
  assert.match((await row()).note, /automatic photo check/);
  env.MODERATION_PROVIDER = 'local';
  await setting('stories.enabled', 0);
  assert.equal((await config()).features.stories, false);
});
