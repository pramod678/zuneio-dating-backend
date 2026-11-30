import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import sharp from 'sharp';
import { io as connect } from 'socket.io-client';
import { api, app, baseUrl, matchedPair, onboardedMember, prisma, testJpeg } from './helpers.js';
import { gifProvider, moderationProvider, storage } from '../src/providers/index.js';
import { openText } from '../src/common/crypto.js';
import { evidenceContext } from '../src/modules/safety/safety.service.js';
import { completeDeletion } from '../src/modules/account/account.service.js';

const V1 = '/api/v1';
let seq = 0;
const cid = () => `media-test-${Date.now()}-${seq++}`;

/** A minimal M4A container: enough for the "is this AAC audio" check. */
const fakeM4a = () => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A '), Buffer.alloc(256, 7)]);

async function upload(member, conversationId, { kind = 'photo', buffer, mimeType, durationMs, waveform } = {}) {
  const buf = buffer ?? (await testJpeg());
  const type = mimeType ?? (kind === 'photo' ? 'image/jpeg' : 'audio/mp4');
  const start = await member.api.post(`${V1}/conversations/${conversationId}/attachments`).send({ kind, mimeType: type, sizeBytes: buf.length, durationMs, waveform });
  assert.equal(start.status, 201, JSON.stringify(start.body));
  const put = await request(app).put(new URL(start.body.data.upload.url).pathname).set('Content-Type', type).send(buf);
  assert.equal(put.status, 200);
  return start.body.data.attachmentId;
}

const send = (member, conversationId, body) => member.api.post(`${V1}/conversations/${conversationId}/messages`).send({ clientMessageId: cid(), ...body });
const history = async (member, conversationId) => (await member.api.get(`${V1}/conversations/${conversationId}/messages`).expect(200)).body.data.items;
const download = async (url) => (await request(app).get(new URL(url).pathname).buffer(true).parse((res, cb) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
}).expect(200)).body;

describe('Photos in chat (FR-MSG-13, FR-SAFE-14)', () => {
  it('unlock once the other member replies, arrive without metadata, and are blurred for the receiver until cleared', async () => {
    const { a, b, conversationId } = await matchedPair();

    // No unsolicited media: nothing until b has replied.
    const early = await a.api.post(`${V1}/conversations/${conversationId}/attachments`).send({ kind: 'photo', mimeType: 'image/jpeg', sizeBytes: 1000 }).expect(403);
    assert.equal(early.body.error.code, 'MSG_MEDIA_AFTER_REPLY');
    await send(b, conversationId, { body: 'Hey there!' }).expect(201);

    const withGps = await testJpeg({ exif: { IFD0: { Make: 'TestCam' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 58/1 0/1' } } });
    assert.ok((await sharp(withGps).metadata()).exif, 'the test photo carries EXIF');
    const attachmentId = await upload(a, conversationId, { buffer: withGps });
    const clientMessageId = cid();
    const sent = (await a.api.post(`${V1}/conversations/${conversationId}/messages`).send({ attachmentId, body: '  Sunset from the hike!  ', clientMessageId }).expect(201)).body.data.message;
    assert.equal(sent.kind, 'photo');
    assert.equal(sent.body, 'Sunset from the hike!');
    assert.equal(sent.attachment.kind, 'photo');
    assert.equal(sent.attachment.blurred, false, 'never blurred for the sender');
    assert.ok(sent.attachment.width > 0 && sent.attachment.height > 0);

    const stored = await download(sent.attachment.url);
    const meta = await sharp(stored).metadata();
    assert.equal(meta.format, 'jpeg');
    assert.equal(meta.exif, undefined, 'location and camera details are removed');

    // No scanner is configured, so nothing is cleared automatically: the receiver chooses to view.
    const received = (await history(b, conversationId))[0];
    assert.equal(received.messageId, sent.messageId);
    assert.equal(received.attachment.blurred, true);
    assert.equal(received.body, 'Sunset from the hike!');
    const inbox = (await b.api.get(`${V1}/conversations`).expect(200)).body.data.items.find((c) => c.conversationId === conversationId);
    assert.equal(inbox.lastMessage.preview, '📷 Sunset from the hike!');
    assert.equal(inbox.lastMessage.kind, 'photo');

    // A retry returns the same message; the same upload can't be sent twice.
    const retry = await a.api.post(`${V1}/conversations/${conversationId}/messages`).send({ attachmentId, clientMessageId }).expect(200);
    assert.equal(retry.body.data.duplicate, true);
    assert.equal((await send(a, conversationId, { attachmentId }).expect(409)).body.error.code, 'MEDIA_ALREADY_SENT');
    // Nobody else can use it.
    await send(b, conversationId, { attachmentId }).expect(404);

    // A photo the scanner clears is shown straight away.
    const original = moderationProvider.checkImage;
    moderationProvider.checkImage = async () => ({ decision: 'approve', labels: [] });
    try {
      const clear = (await send(a, conversationId, { attachmentId: await upload(a, conversationId) }).expect(201)).body.data.message;
      assert.equal((await history(b, conversationId)).find((m) => m.messageId === clear.messageId).attachment.blurred, false);
      moderationProvider.checkImage = async () => ({ decision: 'reject', labels: ['explicit'] });
      const refused = await send(a, conversationId, { attachmentId: await upload(a, conversationId) }).expect(400);
      assert.equal(refused.body.error.code, 'MSG_MEDIA_REJECTED');
    } finally {
      moderationProvider.checkImage = original;
    }

    // Not an image at all.
    const fake = await upload(a, conversationId, { buffer: Buffer.from('definitely not a jpeg, just text pretending'.repeat(10)) });
    assert.equal((await send(a, conversationId, { attachmentId: fake }).expect(400)).body.error.code, 'MSG_MEDIA_REJECTED');
    assert.equal((await a.api.post(`${V1}/conversations/${conversationId}/attachments`).send({ kind: 'photo', mimeType: 'image/gif', sizeBytes: 10 }).expect(400)).body.error.code, 'MEDIA_TYPE_NOT_ALLOWED');
  });

  it('copies a reported photo into the report, so moderators can see it later', async () => {
    const { a, b, conversationId } = await matchedPair();
    await send(b, conversationId, { body: 'Hi' }).expect(201);
    const photo = (await send(a, conversationId, { attachmentId: await upload(a, conversationId) }).expect(201)).body.data.message;
    const made = (await b.api.post(`${V1}/reports`).send({ reportedUserId: a.userId, contentType: 'message', contentRef: photo.messageId, reasonCode: 'harassment' }).expect(201)).body.data;
    const row = await prisma.tbl_user_report.findUnique({ where: { reference_code: made.referenceCode } });
    const entries = JSON.parse(openText(row.evidence_enc, evidenceContext(row.reference_code)));
    const reported = entries.find((e) => e.reported);
    assert.equal(reported.text, '[Photo]');
    assert.equal(reported.media.kind, 'photo');
    assert.match(reported.media.key, /^evidence\//);
    assert.ok((await storage.read(reported.media.key)).length > 0);
  });
});

describe('Account erasure and chat media (FR-ACC-02)', () => {
  it('deletes the photos, voice notes and reactions a deleted member sent, but keeps report evidence', async () => {
    const { a, b, conversationId } = await matchedPair();
    const hello = (await send(b, conversationId, { body: 'Hi!' }).expect(201)).body.data.message;
    const photo = (await send(a, conversationId, { attachmentId: await upload(a, conversationId) }).expect(201)).body.data.message;
    await a.api.put(`${V1}/conversations/${conversationId}/messages/${hello.messageId}/reaction`).send({ emoji: '👍' }).expect(200);
    const made = (await b.api.post(`${V1}/reports`).send({ reportedUserId: a.userId, contentType: 'message', contentRef: photo.messageId, reasonCode: 'harassment' }).expect(201)).body.data;
    const report = await prisma.tbl_user_report.findUnique({ where: { reference_code: made.referenceCode } });
    const evidenceKey = JSON.parse(openText(report.evidence_enc, evidenceContext(report.reference_code))).find((e) => e.reported).media.key;
    const uid = BigInt(a.userId);
    const { storage_key: key } = await prisma.tbl_message_attachment.findFirst({ where: { uploader_user_id: uid } });

    const request = await prisma.tbl_user_deletion_request.create({ data: { user_id: uid, previous_status: 'active', due_at: new Date(Date.now() - 1000) } });
    await completeDeletion(request.request_id);

    assert.equal(await prisma.tbl_message_attachment.count({ where: { uploader_user_id: uid } }), 0);
    assert.equal(await prisma.tbl_message_reaction.count({ where: { user_id: uid } }), 0);
    await assert.rejects(storage.read(key), 'the chat photo file is gone');
    assert.ok((await storage.read(evidenceKey)).length > 0, 'the copy in the report stays for moderators');
    const left = await prisma.tbl_message.findMany({ where: { conversation_id: BigInt(conversationId) }, select: { message_id: true } });
    assert.deepEqual(left.map((m) => m.message_id.toString()), [hello.messageId], 'only the other member’s message remains');
  });
});

describe('Voice notes (FR-MSG-14)', () => {
  it('sends AAC voice notes with their length and waveform, within the length limit', async () => {
    const { a, b, conversationId } = await matchedPair();
    await send(b, conversationId, { body: 'Tell me about it' }).expect(201);

    const waveform = [5, 40, 80, 100, 60, 20];
    const attachmentId = await upload(a, conversationId, { kind: 'voice', buffer: fakeM4a(), durationMs: 4200, waveform });
    const voice = (await send(a, conversationId, { attachmentId }).expect(201)).body.data.message;
    assert.equal(voice.kind, 'voice');
    assert.equal(voice.body, null);
    assert.equal(voice.attachment.durationMs, 4200);
    assert.deepEqual(voice.attachment.waveform, waveform);
    assert.equal(voice.attachment.mimeType, 'audio/mp4');
    assert.ok((await download(voice.attachment.url)).subarray(4, 8).equals(Buffer.from('ftyp')));
    const inbox = (await b.api.get(`${V1}/conversations`).expect(200)).body.data.items.find((c) => c.conversationId === conversationId);
    assert.equal(inbox.lastMessage.preview, '🎤 Voice message');

    const withText = await upload(a, conversationId, { kind: 'voice', buffer: fakeM4a(), durationMs: 1000 });
    assert.equal((await send(a, conversationId, { attachmentId: withText, body: 'hello' }).expect(400)).body.error.code, 'VALIDATION_FAILED');
    const tooLong = await a.api.post(`${V1}/conversations/${conversationId}/attachments`).send({ kind: 'voice', mimeType: 'audio/mp4', sizeBytes: 1000, durationMs: 10 * 60_000 }).expect(400);
    assert.equal(tooLong.body.error.code, 'MSG_VOICE_TOO_LONG');
    await a.api.post(`${V1}/conversations/${conversationId}/attachments`).send({ kind: 'voice', mimeType: 'audio/wav', sizeBytes: 1000, durationMs: 1000 }).expect(400);
    const notAudio = await upload(a, conversationId, { kind: 'voice', buffer: Buffer.alloc(400, 1), durationMs: 1000 });
    assert.equal((await send(a, conversationId, { attachmentId: notAudio }).expect(400)).body.error.code, 'MSG_MEDIA_REJECTED');
  });
});

describe('GIFs (GIPHY through the API)', () => {
  const gif = (id, rating = 'g', host = 'media.giphy.com') => ({
    id,
    title: `GIF ${id}`,
    rating,
    images: {
      fixed_width: { url: `https://${host}/media/${id}/200w.gif`, webp: `https://${host}/media/${id}/200w.webp`, width: '200', height: '150' },
      fixed_width_still: { url: `https://${host}/media/${id}/200w_s.gif` },
    },
  });
  const original = { key: gifProvider.key, fetchJson: gifProvider.fetchJson };
  const calls = [];
  after(() => Object.assign(gifProvider, original));

  it('are off without a key, then searchable and sendable with one, rated pg-13 or milder only', async () => {
    const { a, b, conversationId } = await matchedPair();
    gifProvider.key = null;
    assert.equal((await api().get(`${V1}/config`).expect(200)).body.data.features.gifs, false);
    assert.equal((await a.api.get(`${V1}/gifs`).expect(403)).body.error.code, 'GIFS_UNAVAILABLE');

    gifProvider.key = 'test-giphy-key-0123456789';
    gifProvider.fetchJson = async (url) => {
      calls.push(url);
      const u = new URL(url);
      if (u.pathname.endsWith('/search') || u.pathname.endsWith('/trending')) {
        return { data: [gif('abc'), gif('nsfw', 'r'), gif('evil', 'g', 'evil.example.com'), gif('def', 'pg-13')], pagination: { total_count: 100 } };
      }
      const id = u.pathname.split('/').at(-1);
      return { abc: { data: gif('abc') }, rated: { data: gif('rated', 'r') } }[id] ?? null;
    };
    assert.equal((await api().get(`${V1}/config`).expect(200)).body.data.features.gifs, true);

    const found = (await a.api.get(`${V1}/gifs?q=happy%20dance`).expect(200)).body.data;
    assert.deepEqual(found.items.map((g) => g.id), ['abc', 'def'], 'R-rated and off-GIPHY results are dropped');
    assert.equal(found.items[0].url, 'https://media.giphy.com/media/abc/200w.webp');
    assert.equal(found.next, 24);
    assert.equal(found.attribution, 'Powered by GIPHY');
    const searched = new URL(calls.at(-1));
    assert.equal(searched.searchParams.get('rating'), 'pg-13');
    assert.equal(searched.searchParams.get('q'), 'happy dance');
    await a.api.get(`${V1}/gifs`).expect(200); // trending

    // GIFs are fine before a reply: they come from a rated library, not the sender's camera.
    const sent = (await send(a, conversationId, { gifId: 'abc' }).expect(201)).body.data.message;
    assert.equal(sent.kind, 'gif');
    assert.equal(sent.gif.url, 'https://media.giphy.com/media/abc/200w.webp');
    assert.equal(sent.gif.width, 200);
    assert.equal((await history(b, conversationId))[0].gif.id, 'abc');
    assert.equal((await send(a, conversationId, { gifId: 'rated' }).expect(400)).body.error.code, 'MSG_GIF_UNAVAILABLE');
    assert.equal((await send(a, conversationId, { gifId: 'missing' }).expect(400)).body.error.code, 'MSG_GIF_UNAVAILABLE');
    await send(a, conversationId, { gifId: 'abc', body: 'lol' }).expect(400);
    await send(a, conversationId, { gifId: '../../etc' }).expect(400);
  });
});

describe('Replies and reactions (FR-MSG-10)', () => {
  it('quotes the message replied to, and syncs one reaction per member from a fixed set', async () => {
    const { a, b, conversationId } = await matchedPair();
    const other = await matchedPair();
    const question = (await send(b, conversationId, { body: 'Coffee or chai?' }).expect(201)).body.data.message;
    const elsewhere = (await send(other.a, other.conversationId, { body: 'Elsewhere' }).expect(201)).body.data.message;

    const reply = (await send(a, conversationId, { body: 'Chai, always', replyToId: question.messageId }).expect(201)).body.data.message;
    assert.deepEqual(reply.replyTo, { messageId: question.messageId, mine: false, kind: 'text', preview: 'Coffee or chai?' });
    const asB = (await history(b, conversationId))[0];
    assert.equal(asB.replyTo.mine, true);
    assert.equal((await send(a, conversationId, { body: 'x', replyToId: elsewhere.messageId }).expect(400)).body.error.code, 'MSG_REPLY_NOT_FOUND');

    const socket = await new Promise((resolve, reject) => {
      const s = connect(baseUrl, { path: '/realtime', auth: { token: b.accessToken }, transports: ['websocket'], reconnection: false });
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
    });
    try {
      const pushed = new Promise((resolve) => socket.once('message:reaction', resolve));
      const react = (emoji) => a.api.put(`${V1}/conversations/${conversationId}/messages/${question.messageId}/reaction`).send({ emoji });
      assert.deepEqual((await react('❤️').expect(200)).body.data.reactions, [{ emoji: '❤️', mine: true }]);
      const event = await pushed;
      assert.equal(event.messageId, question.messageId);
      assert.deepEqual(event.reactions, [{ emoji: '❤️', mine: false }]);

      await react('😂').expect(200);
      await b.api.put(`${V1}/conversations/${conversationId}/messages/${question.messageId}/reaction`).send({ emoji: '🔥' }).expect(200);
      const shown = (await history(b, conversationId)).find((m) => m.messageId === question.messageId).reactions;
      assert.deepEqual(shown, [{ emoji: '😂', mine: false }, { emoji: '🔥', mine: true }]);
      await react(null).expect(200);
      assert.equal((await history(b, conversationId)).find((m) => m.messageId === question.messageId).reactions.length, 1);

      await react('🍆').expect(400);
      await other.a.api.put(`${V1}/conversations/${conversationId}/messages/${question.messageId}/reaction`).send({ emoji: '❤️' }).expect(404);
    } finally {
      socket.close();
    }
  });

  it('still sends plain text, and refuses an empty message', async () => {
    const m = await onboardedMember();
    const { a, conversationId } = await matchedPair();
    assert.equal((await send(a, conversationId, {}).expect(400)).body.error.code, 'MSG_EMPTY');
    const text = (await send(a, conversationId, { body: 'Plain hello' }).expect(201)).body.data.message;
    assert.equal(text.kind, 'text');
    assert.equal(text.attachment, null);
    assert.deepEqual(text.reactions, []);
    assert.equal(text.replyTo, null);
    await m.api.post(`${V1}/conversations/${conversationId}/attachments`).send({ kind: 'photo', mimeType: 'image/jpeg', sizeBytes: 10 }).expect(404);
  });
});
