import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { openText } from '../src/common/crypto.js';
import { readMp4, withoutMetadata } from '../src/common/mp4.js';
import { invalidateSettings } from '../src/common/settings.js';
import { env } from '../src/config/env.js';
import { handlers } from '../src/jobs/handlers.js';
import { completeDeletion } from '../src/modules/account/account.service.js';
import { evidenceContext } from '../src/modules/safety/safety.service.js';
import { moderationProvider, storage } from '../src/providers/index.js';
import { clearLimits, http, match, member, prisma, redis, staff } from './setup/app.js';
import { box, makeMp4 } from './setup/mp4.js';

const HOUR = 3_600_000;
const data = (r) => r.body.data;
const code = (r) => r.body.error.code;
const PLACE = '+23.0225+072.5714/';

const files = new Map();
const real = { read: storage.read, write: storage.write, remove: storage.remove, checkImage: moderationProvider.checkImage };
let free;
let dir;

const setting = async (key, value) => {
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value }, update: { value } });
  invalidateSettings();
};
const includeInFree = (on) => prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: { ...free.entitlements, videoMessages: on } } });

before(async () => {
  storage.read = async (key) => {
    if (!files.has(key)) throw new Error('no such file');
    return files.get(key);
  };
  storage.write = async (key, buf) => void files.set(key, buf);
  storage.remove = async (key) => void files.delete(key);
  free = await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: 'free' } });
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zuneio-test-'));
});
after(async () => {
  Object.assign(storage, { read: real.read, write: real.write, remove: real.remove });
  moderationProvider.checkImage = real.checkImage;
  delete env.FFMPEG_PATH;
  await prisma.tbl_app_setting.deleteMany({ where: { setting_key: { startsWith: 'messages.video_' } } });
  await prisma.tbl_app_setting.deleteMany({ where: { setting_key: 'messages.attachments_per_day' } });
  await prisma.tbl_subscription_plan.update({ where: { plan_key: 'free' }, data: { entitlements: free.entitlements } });
  await fs.rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await clearLimits();
  const keys = await redis.keys('msg:block:*');
  if (keys.length) await redis.del(keys);
  files.clear();
  delete env.FFMPEG_PATH;
  await includeInFree(true);
  for (const [k, v] of Object.entries({ 'messages.video_enabled': 1, 'messages.video_max_seconds': 30, 'messages.video_max_bytes': 20 * 1024 * 1024, 'messages.attachments_per_day': 100 })) await setting(k, v);
});

/** Two matches who have both written, so media is allowed. */
async function pair() {
  const [a, b] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' })];
  const c = await match(a, b);
  await c.say(a, 'Hi');
  await c.say(b, 'Hello');
  return { a, b, c, url: `/conversations/${c.conversationId}` };
}
async function upload(m, url, file = makeMp4(), more = {}) {
  const r = data(await m.post(`${url}/videos`, { mimeType: 'video/mp4', sizeBytes: file.length, durationMs: 4000, ...more }).expect(201));
  const row = await prisma.tbl_chat_video.findUnique({ where: { video_id: BigInt(r.videoId) } });
  files.set(row.quarantine_key, file);
  return r.videoId;
}
const send = (m, url, id, body = {}) => m.post(`${url}/videos/${id}/send`, body);
const last = async (m, url) => data(await m.get(`${url}/messages`).expect(200)).items[0];

test('reading an MP4: length, upright size, codec; anything else is refused', () => {
  assert.deepEqual(readMp4(makeMp4()), { durationMs: 4000, width: 720, height: 1280, codec: 'avc1' });
  assert.deepEqual(readMp4(makeMp4({ upright: false, codec: 'hvc1', ms: 1500 })), { durationMs: 1500, width: 1280, height: 720, codec: 'hvc1' });
  const good = makeMp4();
  for (const [what, bytes] of Object.entries({
    'a photo': Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(40)]),
    nothing: Buffer.alloc(0),
    'sound only': makeMp4({ video: false }),
    'another codec': makeMp4({ codec: 'vp09' }),
    'no length': makeMp4({ ms: 0 }),
    'no size': makeMp4({ width: 0 }),
    'cut short': good.subarray(0, good.length - 40),
    'no pictures': makeMp4({ media: Buffer.alloc(0) }),
    'a size that points past the end': Buffer.concat([good, Buffer.from([0x7f, 0xff, 0xff, 0xff]), Buffer.from('free')]),
    'boxes without end': Buffer.concat([good, ...Array.from({ length: 6000 }, () => box('free'))]),
  })) assert.equal(readMp4(bytes), null, what);
});

test('where it was recorded is blanked without moving anything', () => {
  const before_ = makeMp4({ place: PLACE });
  const cleaned = withoutMetadata(before_);
  assert.ok(before_.includes('072.5714') && before_.includes('location'));
  assert.ok(!cleaned.includes('072.5714') && !cleaned.includes('location'));
  assert.equal(cleaned.length, before_.length);
  assert.equal(cleaned.indexOf('pictures and sound'), before_.indexOf('pictures and sound'));
  assert.deepEqual(readMp4(cleaned), readMp4(before_));
});

test('a video goes out once, plays for both, and starts covered for the receiver when nothing checked it', async () => {
  const { a, b, c, url } = await pair();
  const id = await upload(a, url, makeMp4({ place: PLACE }), { mirrored: true });
  const clientMessageId = 'video-message-1';
  const sent = data(await send(a, url, id, { clientMessageId }).expect(201));
  assert.deepEqual([sent.message.kind, sent.message.attachment, sent.message.gif, sent.message.video.covered], ['text', null, null, false]);
  assert.deepEqual([sent.message.video.durationMs, sent.message.video.width, sent.message.video.height], [4000, 720, 1280]);
  assert.equal(data(await send(a, url, id, { clientMessageId }).expect(200)).message.messageId, sent.message.messageId);
  assert.equal(code(await send(a, url, id).expect(409)), 'MEDIA_ALREADY_SENT');

  const got = await last(b, url);
  assert.deepEqual([got.video.covered, got.video.check, got.video.mirrored], [true, 'unchecked', true]);
  assert.match(got.video.url, /response-content-type=video%2Fmp4/);
  assert.equal(got.body, '🎥 Video message. Update the app to watch it.', 'older apps still say what arrived');
  assert.equal(data(await b.get('/conversations').expect(200)).items[0].lastMessage.preview, '🎥 Video message');

  const row = await prisma.tbl_chat_video.findUnique({ where: { video_id: BigInt(id) } });
  assert.deepEqual([row.status, row.message_id.toString(), [...files.keys()]], ['ready', sent.message.messageId, [row.storage_key]]);
  assert.match(row.storage_key, new RegExp(`^chat/${c.conversationId}/.+\\.mp4$`));
  assert.ok(!files.get(row.storage_key).includes('072.5714'), 'where it was recorded is gone');
  // Their reply quotes it by name.
  const reply = data(await b.post(`${url}/messages`, { body: 'Ha!', replyToId: sent.message.messageId }).expect(201));
  assert.equal(reply.message.replyTo.preview, '🎥 Video message');
});

test('who may send one, where, and what', async () => {
  const { a, b, url } = await pair();
  const start = (m, body = {}) => m.post(`${url}/videos`, { mimeType: 'video/mp4', sizeBytes: 1000, durationMs: 4000, ...body });
  assert.equal(code(await start(a, { mimeType: 'video/quicktime' }).expect(400)), 'MEDIA_TYPE_NOT_ALLOWED');
  assert.equal(code(await start(a, { sizeBytes: 21 * 1024 * 1024 }).expect(400)), 'MEDIA_TOO_LARGE');
  assert.equal(code(await start(a, { durationMs: 40_000 }).expect(400)), 'MSG_VIDEO_TOO_LONG');
  const stranger = await member();
  await start(stranger).expect(404);
  const id = await upload(a, url);
  assert.equal(code(await send(b, url, id).expect(404)), 'MEDIA_NOT_FOUND');
  await send(stranger, url, id).expect(404);

  // Someone who hasn't answered isn't sent videos.
  const [x, y] = [await member(), await member({ name: 'Dev' })];
  const quiet = await match(x, y);
  const early = await x.post(`/conversations/${quiet.conversationId}/videos`, { mimeType: 'video/mp4', sizeBytes: 1000, durationMs: 4000 }).expect(403);
  assert.equal(code(early), 'MSG_MEDIA_AFTER_REPLY');
  assert.equal(early.body.error.message, 'You can send video messages once Dev has replied.');

  await includeInFree(false);
  assert.equal(code(await start(a).expect(403)), 'BILLING_UPGRADE_REQUIRED');
  await includeInFree(true);
  await setting('messages.attachments_per_day', 1);
  assert.equal(code(await start(a).expect(429)), 'MEDIA_DAILY_LIMIT');
  await setting('messages.video_enabled', 0);
  assert.equal(code(await start(b).expect(403)), 'VIDEO_OFF');
  assert.equal(code(await send(a, url, id).expect(403)), 'VIDEO_OFF');
});

test('what was uploaded is looked at, not what the app said about it', async () => {
  const { a, url } = await pair();
  const nothing = data(await a.post(`${url}/videos`, { mimeType: 'video/mp4', sizeBytes: 1000, durationMs: 4000 }).expect(201)).videoId;
  assert.equal(code(await send(a, url, nothing).expect(400)), 'MEDIA_NOT_UPLOADED');
  const not = await upload(a, url, Buffer.from('%PDF-1.7 not a video at all'));
  assert.equal(code(await send(a, url, not).expect(400)), 'MSG_MEDIA_REJECTED');
  assert.equal(code(await send(a, url, not).expect(400)), 'MSG_MEDIA_REJECTED', 'and stays refused');
  const long = await upload(a, url, makeMp4({ ms: 120_000 }));
  assert.equal(code(await send(a, url, long).expect(400)), 'MSG_VIDEO_TOO_LONG');
  await setting('messages.video_max_bytes', 1_000_000);
  const big = await upload(a, url, makeMp4());
  files.set((await prisma.tbl_chat_video.findUnique({ where: { video_id: BigInt(big) } })).quarantine_key, makeMp4({ media: Buffer.alloc(1_100_000, 1) }));
  assert.equal(code(await send(a, url, big).expect(400)), 'MEDIA_TOO_LARGE');
  assert.equal(files.size, 0, 'refused uploads are deleted');
  assert.equal(await prisma.tbl_message.count({ where: { sender_user_id: a.id } }), 1, 'only the greeting');
});

/** A stand-in for ffmpeg: writes the same picture three times to the name it was given. */
async function fakeFfmpeg(script) {
  const picture = path.join(dir, 'frame.jpg');
  await sharp({ create: { width: 32, height: 32, channels: 3, background: '#369' } }).jpeg().toFile(picture);
  const program = path.join(dir, `ffmpeg-${Math.random().toString(36).slice(2)}`);
  await fs.writeFile(program, `#!/bin/sh\n${script.replaceAll('$PICTURE', `"${picture}"`)}\n`, { mode: 0o755 });
  return program;
}
const COPY = 'for out; do :; done\nfor n in 1 2 3; do cp $PICTURE "$(printf "$out" $n)"; done\necho "$@" > "$(dirname "$0")/args"';

test('with ffmpeg, pictures from the video go through the photo check', async () => {
  const { a, b, url } = await pair();
  env.FFMPEG_PATH = await fakeFfmpeg(COPY);
  let answers = [];
  let looked = 0;
  moderationProvider.checkImage = async (_buffer, options) => {
    assert.deepEqual(options, { requireFace: false });
    looked += 1;
    return { decision: answers.shift() ?? 'approve' };
  };
  await send(a, url, await upload(a, url)).expect(201);
  assert.equal(looked, 3);
  assert.deepEqual([(await last(b, url)).video.check, (await last(b, url)).video.covered], ['clear', false]);
  const args = await fs.readFile(path.join(dir, 'args'), 'utf8');
  assert.match(args, /-protocol_whitelist file -f mov -i .*in\.mp4/);
  assert.deepEqual((await fs.readdir(os.tmpdir())).filter((n) => n.startsWith('zuneio-video-')), [], 'nothing is left on the disk');

  // "Cover photos in chat" covers these too.
  await prisma.tbl_privacy_setting.upsert({ where: { user_id: b.id }, create: { user_id: b.id, blur_chat_photos: true }, update: { blur_chat_photos: true } });
  assert.deepEqual([(await last(b, url)).video.covered, (await last(b, url)).video.coveredByChoice], [true, true]);

  answers = ['approve', 'review', 'approve'];
  await send(a, url, await upload(a, url)).expect(201);
  assert.deepEqual([(await last(b, url)).video.check, (await last(b, url)).video.covered], ['flagged', true]);

  answers = ['approve', 'reject'];
  const refused = await upload(a, url);
  assert.match((await send(a, url, refused).expect(400)).body.error.message, /community guidelines/);
  assert.equal(files.size, 2);

  // A program that fails leaves the video unchecked, and says so.
  env.FFMPEG_PATH = await fakeFfmpeg('exit 1');
  await send(a, url, await upload(a, url)).expect(201);
  assert.equal((await last(b, url)).video.check, 'unchecked');
  env.FFMPEG_PATH = '/nowhere/ffmpeg';
  await send(a, url, await upload(a, url)).expect(201);
  assert.equal((await last(b, url)).video.check, 'unchecked');
});

test('not forwarded, not kept as a memory; unsending takes it out of the chat', async () => {
  const { a, b, url } = await pair();
  const d = await member();
  const other = await match(a, d);
  const { message } = data(await send(a, url, await upload(a, url)).expect(201));
  assert.equal(code(await a.post(`${url}/messages/${message.messageId}/forward`, { conversationIds: [String(other.conversationId)] }).expect(400)), 'MSG_FORWARD_NOT_ALLOWED');
  assert.equal(code(await b.post(`${url}/memories`, { messageId: message.messageId }).expect(400)), 'MEMORY_NOT_A_MESSAGE');
  await a.del(`${url}/messages/${message.messageId}?for=everyone`).expect(200);
  const gone = await last(b, url);
  assert.deepEqual([gone.kind, gone.video, gone.body], ['deleted', null, null]);
});

test('a reported video is copied for staff', async () => {
  const { a, b, url } = await pair();
  const { message } = data(await send(a, url, await upload(a, url)).expect(201));
  const { referenceCode } = data(await b.post('/reports', { reportedUserId: String(a.id), contentType: 'message', contentRef: message.messageId, reasonCode: 'harassment' }).expect(201));
  const row = await prisma.tbl_user_report.findUnique({ where: { reference_code: referenceCode } });
  const entry = JSON.parse(openText(row.evidence_enc, evidenceContext(referenceCode))).find((e) => e.reported);
  assert.deepEqual([entry.text, entry.media.kind, entry.media.mimeType], ['[🎥 Video message]', 'video', 'video/mp4']);
  assert.ok(files.has(entry.media.key));
  const admin = await staff();
  const shown = data(await admin.get(`/moderation/cases/${row.case_id}`).expect(200)).reports[0].evidence.find((e) => e.reported);
  assert.equal(shown.media.kind, 'video');
  assert.match(shown.media.url, /response-content-type=video%2Fmp4/);
});

test('unsent uploads are swept away, and deleting an account removes its videos', async () => {
  const { a, url } = await pair();
  const [sentId, left, fresh] = [await upload(a, url), await upload(a, url), await upload(a, url)];
  await send(a, url, sentId).expect(201);
  await prisma.tbl_chat_video.updateMany({ where: { video_id: { in: [BigInt(left), BigInt(sentId)] } }, data: { created_date: new Date(Date.now() - 25 * HOUR) } });
  const swept = (await handlers['stories.sweep']({})).videos;
  assert.ok(swept >= 1);
  assert.deepEqual((await prisma.tbl_chat_video.findMany({ where: { uploader_user_id: a.id }, orderBy: { video_id: 'asc' } })).map((v) => v.video_id.toString()), [sentId, fresh]);
  assert.equal(files.size, 2);
  const request = await prisma.tbl_user_deletion_request.create({ data: { user_id: a.id, previous_status: 'active', due_at: new Date(Date.now() - 60_000) } });
  assert.equal(await completeDeletion(request.request_id), true);
  assert.equal(files.size, 0);
});

test('the app is told once a plan has it, and staff see how it runs', async () => {
  const config = async () => data(await http.get('/api/v1/config').expect(200));
  await includeInFree(false);
  assert.equal((await config()).features.videoMessages, false);
  await includeInFree(true);
  assert.equal((await config()).features.videoMessages, true);
  assert.deepEqual([(await config()).limits.videoMaxSeconds, (await config()).limits.videoMaxBytes], [30, 20 * 1024 * 1024]);
  await setting('messages.video_max_bytes', 90_000_000);
  assert.equal((await config()).limits.videoMaxBytes, env.STORAGE_MAX_READ_BYTES, 'never more than the server can read back');
  const admin = await staff();
  const row = async () => data(await admin.get('/extras/overview').expect(200)).items.find((i) => i.key === 'videoMessages');
  assert.match((await row()).note, /without a content check/);
  env.FFMPEG_PATH = 'ffmpeg';
  assert.match((await row()).note, /are checked on this server/);
});
