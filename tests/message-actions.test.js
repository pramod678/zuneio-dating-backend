import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { app, matchedPair, onboardedMember, prisma, testJpeg } from './helpers.js';

const V1 = '/api/v1';
let seq = 0;
const cid = () => `actions-test-${Date.now()}-${seq++}`;
const send = (member, conversationId, body) => member.api.post(`${V1}/conversations/${conversationId}/messages`).send({ clientMessageId: cid(), ...body });
const sendText = async (member, conversationId, body) => (await send(member, conversationId, { body }).expect(201)).body.data.message;
const history = async (member, conversationId) => (await member.api.get(`${V1}/conversations/${conversationId}/messages`).expect(200)).body.data.items;

/** `a` matched with both `b` and `c`. */
async function triangle() {
  const { a, b, conversationId: ab } = await matchedPair();
  const c = await onboardedMember();
  await a.api.post(`${V1}/discovery/action`).send({ targetUserId: c.userId, action: 'like' }).expect(200);
  const r = await c.api.post(`${V1}/discovery/action`).send({ targetUserId: a.userId, action: 'like' }).expect(200);
  return { a, b, c, ab, ac: r.body.data.match.conversationId };
}

async function sendPhoto(member, conversationId) {
  const buf = await testJpeg();
  const start = await member.api.post(`${V1}/conversations/${conversationId}/attachments`).send({ kind: 'photo', mimeType: 'image/jpeg', sizeBytes: buf.length }).expect(201);
  await request(app).put(new URL(start.body.data.upload.url).pathname).set('Content-Type', 'image/jpeg').send(buf).expect(200);
  return (await send(member, conversationId, { attachmentId: start.body.data.attachmentId }).expect(201)).body.data.message;
}

describe('Message actions: forward, delete, star', () => {
  it('forwards a message to other chats as a new "Forwarded" message', async () => {
    const { a, b, c, ab, ac } = await triangle();
    const msg = await sendText(a, ab, 'Have you seen this café?');

    const res = await a.api.post(`${V1}/conversations/${ab}/messages/${msg.messageId}/forward`).send({ conversationIds: [ac, ab] }).expect(200);
    const [toC, same] = res.body.data.results;
    assert.equal(toC.ok, true);
    assert.equal(toC.message.forwarded, true);
    assert.equal(toC.message.body, 'Have you seen this café?');
    assert.equal(same.ok, false);
    assert.equal(same.code, 'MSG_FORWARD_SAME_CHAT');

    const inC = (await history(c, ac))[0];
    assert.equal(inC.forwarded, true);
    assert.equal(inC.body, 'Have you seen this café?');
    assert.equal((await history(b, ab))[0].forwarded, false, 'the original is not marked');

    // Not in a chat you're part of: refused for that chat only.
    const stranger = await matchedPair();
    const other = await a.api.post(`${V1}/conversations/${ab}/messages/${msg.messageId}/forward`).send({ conversationIds: [stranger.conversationId] }).expect(200);
    assert.equal(other.body.data.results[0].ok, false);

    const tooMany = await a.api.post(`${V1}/conversations/${ab}/messages/${msg.messageId}/forward`).send({ conversationIds: ['1', '2', '3', '4', '5', '6'] }).expect(400);
    assert.equal(tooMany.body.error.code, 'MSG_FORWARD_TOO_MANY');
  });

  it('copies your own photos when forwarding, but never photos you received', async () => {
    const { a, b, c, ab, ac } = await triangle();
    await sendText(b, ab, 'Hi!');
    await sendText(c, ac, 'Hello!');
    const photo = await sendPhoto(a, ab);

    const res = await a.api.post(`${V1}/conversations/${ab}/messages/${photo.messageId}/forward`).send({ conversationIds: [ac] }).expect(200);
    const copy = res.body.data.results[0];
    assert.equal(copy.ok, true, JSON.stringify(copy));
    assert.equal(copy.message.kind, 'photo');
    const [orig, fwd] = await Promise.all([
      prisma.tbl_message_attachment.findFirst({ where: { message_id: BigInt(photo.messageId) } }),
      prisma.tbl_message_attachment.findFirst({ where: { message_id: BigInt(copy.message.messageId) } }),
    ]);
    assert.notEqual(fwd.storage_key, orig.storage_key, 'each chat has its own file');
    assert.equal(fwd.conversation_id, BigInt(ac));

    // b received it, so b can't pass it on.
    const refused = await b.api.post(`${V1}/conversations/${ab}/messages/${photo.messageId}/forward`).send({ conversationIds: [ab] }).expect(403);
    assert.equal(refused.body.error.code, 'MSG_FORWARD_NOT_ALLOWED');
  });

  it('deletes for me only, or for everyone within the window', async () => {
    const { a, b, conversationId } = await matchedPair();
    const first = await sendText(a, conversationId, 'First');
    const second = await sendText(a, conversationId, 'Second');
    await b.api.put(`${V1}/conversations/${conversationId}/messages/${second.messageId}/reaction`).send({ emoji: '❤️' }).expect(200);

    // For me: gone for b, still there for a.
    await b.api.delete(`${V1}/conversations/${conversationId}/messages/${first.messageId}?for=me`).expect(200);
    assert.ok(!(await history(b, conversationId)).some((m) => m.messageId === first.messageId));
    assert.ok((await history(a, conversationId)).some((m) => m.messageId === first.messageId));

    // Only the sender can delete for everyone.
    const notYours = await b.api.delete(`${V1}/conversations/${conversationId}/messages/${second.messageId}?for=everyone`).expect(403);
    assert.equal(notYours.body.error.code, 'MSG_DELETE_NOT_YOURS');

    const res = await a.api.delete(`${V1}/conversations/${conversationId}/messages/${second.messageId}?for=everyone`).expect(200);
    assert.equal(res.body.data.message.kind, 'deleted');
    const seen = (await history(b, conversationId)).find((m) => m.messageId === second.messageId);
    assert.equal(seen.kind, 'deleted');
    assert.equal(seen.body, null);
    assert.deepEqual(seen.reactions ?? [], []);
    const inbox = (await b.api.get(`${V1}/conversations`).expect(200)).body.data.items.find((c) => c.conversationId === conversationId);
    assert.equal(inbox.lastMessage.preview, 'This message was deleted');

    // Kept (encrypted) for safety review; can't be reacted to, replied to or forwarded.
    const row = await prisma.tbl_message.findUnique({ where: { message_id: BigInt(second.messageId) } });
    assert.ok(row.unsent_at && row.body_enc);
    await b.api.put(`${V1}/conversations/${conversationId}/messages/${second.messageId}/reaction`).send({ emoji: '😂' }).expect(404);
    await a.api.post(`${V1}/conversations/${conversationId}/messages/${second.messageId}/forward`).send({ conversationIds: [conversationId] }).expect(404);

    // Too old.
    const old = await sendText(a, conversationId, 'Old');
    await prisma.tbl_message.update({ where: { message_id: BigInt(old.messageId) }, data: { created_date: new Date(Date.now() - 3 * 86_400_000) } });
    const late = await a.api.delete(`${V1}/conversations/${conversationId}/messages/${old.messageId}?for=everyone`).expect(403);
    assert.equal(late.body.error.code, 'MSG_DELETE_TOO_LATE');
    await a.api.delete(`${V1}/conversations/${conversationId}/messages/${old.messageId}`).expect(200);
  });

  it('stars and unstars messages, privately', async () => {
    const { a, b, conversationId } = await matchedPair();
    const msg = await sendText(b, conversationId, 'Remember: Saturday 7pm');

    await a.api.put(`${V1}/conversations/${conversationId}/messages/${msg.messageId}/star`).send({ starred: true }).expect(200);
    assert.equal((await history(a, conversationId))[0].starred, true);
    assert.equal((await history(b, conversationId))[0].starred, false, 'stars are private');

    const list = (await a.api.get(`${V1}/conversations/starred`).expect(200)).body.data.items;
    assert.equal(list.length, 1);
    assert.equal(list[0].conversationId, conversationId);
    assert.equal(list[0].message.body, 'Remember: Saturday 7pm');
    assert.ok(list[0].chatName);

    await a.api.put(`${V1}/conversations/${conversationId}/messages/${msg.messageId}/star`).send({ starred: false }).expect(200);
    assert.equal((await a.api.get(`${V1}/conversations/starred?conversationId=${conversationId}`).expect(200)).body.data.items.length, 0);

    // Deleting for me also removes my star.
    await a.api.put(`${V1}/conversations/${conversationId}/messages/${msg.messageId}/star`).send({ starred: true }).expect(200);
    await a.api.delete(`${V1}/conversations/${conversationId}/messages/${msg.messageId}?for=me`).expect(200);
    assert.equal((await a.api.get(`${V1}/conversations/starred`).expect(200)).body.data.items.length, 0);
  });

  it('passes on "typing…" to the other member, at most every 2 seconds, and says when the chat matched', async () => {
    const { a, conversationId } = await matchedPair();
    assert.equal((await a.api.post(`${V1}/conversations/${conversationId}/typing`).expect(200)).body.data.sent, true);
    assert.equal((await a.api.post(`${V1}/conversations/${conversationId}/typing`).expect(200)).body.data.sent, false);
    const stranger = await onboardedMember();
    await stranger.api.post(`${V1}/conversations/${conversationId}/typing`).expect(404);
    const header = (await a.api.get(`${V1}/conversations/${conversationId}/messages`).expect(200)).body.data.conversation;
    assert.ok(header.matchedAt);
  });
});
