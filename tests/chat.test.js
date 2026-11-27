import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { io as connect } from 'socket.io-client';
import { adminAgent, baseUrl, matchedPair, onboardedMember, prisma, waitFor } from './helpers.js';
import { analyzeMessage, isMassMessage, warningFor } from '../src/modules/chat/chat.safety.js';
import { normalizeBody } from '../src/modules/chat/chat.service.js';

const send = (member, conversationId, body, extra = {}) => member.api.post(`/api/v1/conversations/${conversationId}/messages`).send({ body, ...extra });

describe('Chat (FR-MSG-01–05)', () => {
  it('opens only after a mutual match, and strangers get not-found', async () => {
    const { a, conversationId } = await matchedPair();
    const stranger = await onboardedMember();
    assert.equal((await stranger.api.get(`/api/v1/conversations/${conversationId}/messages`)).status, 404);
    assert.equal((await send(stranger, conversationId, 'hello')).status, 404);
    const inbox = (await a.api.get('/api/v1/conversations').expect(200)).body.data;
    assert.ok(inbox.items.some((c) => c.conversationId === conversationId && c.lastMessage === null));
  });

  it('stores bodies encrypted, tracks delivery and read state, and counts unread messages', async () => {
    const { a, b, conversationId } = await matchedPair();
    const first = await send(a, conversationId, 'Hi! How was your weekend?').expect(201);
    await send(a, conversationId, 'I went trekking near Nandi Hills').expect(201);

    const row = await prisma.tbl_message.findUnique({ where: { message_id: BigInt(first.body.data.message.messageId) } });
    assert.ok(!row.body_enc.includes('weekend'), 'body must not be stored in clear');
    assert.match(row.body_enc, /^k1\./);

    const inbox = (await b.api.get('/api/v1/conversations').expect(200)).body.data;
    const item = inbox.items.find((c) => c.conversationId === conversationId);
    assert.equal(item.unreadCount, 2);
    assert.equal(item.lastMessage.preview, 'I went trekking near Nandi Hills');
    assert.ok(inbox.unreadTotal >= 2);

    const history = (await b.api.get(`/api/v1/conversations/${conversationId}/messages`).expect(200)).body.data;
    assert.deepEqual(history.items.map((m) => m.body), ['I went trekking near Nandi Hills', 'Hi! How was your weekend?']);
    assert.equal(history.items[0].mine, false);

    // Opening the inbox delivered both messages; reading marks them read for the sender.
    let mine = (await a.api.get(`/api/v1/conversations/${conversationId}/messages`).expect(200)).body.data.items;
    assert.deepEqual(mine.map((m) => m.status), ['delivered', 'delivered']);
    await b.api.post(`/api/v1/conversations/${conversationId}/read`).send({ upToMessageId: history.items[0].messageId }).expect(200);
    mine = (await a.api.get(`/api/v1/conversations/${conversationId}/messages`).expect(200)).body.data.items;
    assert.deepEqual(mine.map((m) => m.status), ['read', 'read']);
    const after = (await b.api.get('/api/v1/conversations').expect(200)).body.data.items.find((c) => c.conversationId === conversationId);
    assert.equal(after.unreadCount, 0);
  });

  it('hides read state from both members when either turns read receipts off (FR-MSG-09)', async () => {
    const { a, b, conversationId } = await matchedPair();
    const m = (await send(a, conversationId, 'Read receipts test').expect(201)).body.data.message;
    await b.api.put('/api/v1/notifications/settings').send({ readReceipts: false }).expect(200);
    await b.api.post(`/api/v1/conversations/${conversationId}/read`).send({ upToMessageId: m.messageId }).expect(200);
    const mine = (await a.api.get(`/api/v1/conversations/${conversationId}/messages`).expect(200)).body.data;
    assert.equal(mine.conversation.readReceipts, false);
    assert.equal(mine.items[0].status, 'delivered');
    assert.equal(mine.items[0].readAt, null);
  });

  it('a retried send with the same clientMessageId returns the original message', async () => {
    const { a, conversationId } = await matchedPair();
    const one = await send(a, conversationId, 'Only once please', { clientMessageId: 'client-msg-0001' }).expect(201);
    const two = await send(a, conversationId, 'Only once please', { clientMessageId: 'client-msg-0001' }).expect(200);
    assert.equal(two.body.data.duplicate, true);
    assert.equal(two.body.data.message.messageId, one.body.data.message.messageId);
    assert.equal(await prisma.tbl_message.count({ where: { conversation_id: BigInt(conversationId) } }), 1);
  });

  it('SRS §7.2: a burst of messages from a new account pauses sending with retry-after', async () => {
    const { a, conversationId } = await matchedPair();
    for (let i = 1; i <= 8; i += 1) await send(a, conversationId, `message number ${i}`).expect(201);
    const blocked = await send(a, conversationId, 'one too many');
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, 'MSG_SEND_BLOCKED');
    assert.ok(Number(blocked.headers['retry-after']) > 0);
    assert.equal((await send(a, conversationId, 'still paused')).status, 429);
  });

  it('rejects empty and over-long messages and strips control characters', async () => {
    const { a, conversationId } = await matchedPair();
    assert.equal((await send(a, conversationId, '   \n  ')).body.error.code, 'MSG_EMPTY');
    assert.equal((await send(a, conversationId, 'x'.repeat(1001))).body.error.code, 'MSG_TOO_LONG');
    assert.equal(normalizeBody('hi‮there\u0007\n\n\n\nbye'), 'hithere\n\nbye');
  });

  it('unmatch closes the conversation for both members', async () => {
    const { a, b, matchId, conversationId } = await matchedPair();
    await send(a, conversationId, 'Before the unmatch').expect(201);
    await b.api.post(`/api/v1/matches/${matchId}/unmatch`).send().expect(200);
    assert.equal((await a.api.get(`/api/v1/conversations/${conversationId}/messages`)).status, 404);
    assert.equal((await send(a, conversationId, 'after')).status, 404);
    assert.ok(!(await b.api.get('/api/v1/conversations')).body.data.items.some((c) => c.conversationId === conversationId));
  });

  it('FR-MSG-08: suggests starters from shared interests, only for your own matches', async () => {
    const { a, matchId } = await matchedPair();
    const r = (await a.api.get(`/api/v1/icebreakers?matchId=${matchId}`).expect(200)).body.data;
    assert.ok(r.sharedInterests.length > 0);
    assert.ok(r.suggestions.some((s) => s.includes(r.sharedInterests[0].toLowerCase())));
    const stranger = await onboardedMember();
    assert.equal((await stranger.api.get(`/api/v1/icebreakers?matchId=${matchId}`)).status, 404);
  });

  it('FR-MSG-04: muting a conversation stops its notifications', async () => {
    const { a, b, conversationId } = await matchedPair();
    await b.api.put(`/api/v1/conversations/${conversationId}/mute`).send({ muted: true }).expect(200);
    await send(a, conversationId, 'You will not be notified').expect(201);
    const deepLink = `zuneio://chat/${conversationId}`;
    assert.equal(await prisma.tbl_notification.count({ where: { user_id: BigInt(b.userId), deep_link: deepLink } }), 0);
    const item = (await b.api.get('/api/v1/conversations')).body.data.items.find((c) => c.conversationId === conversationId);
    assert.equal(item.muted, true);
  });
});

describe('Chat safety (FR-MSG-07, FR-SAFE-10)', () => {
  it('flags payment, code and link patterns and picks the most serious warning', () => {
    assert.deepEqual(analyzeMessage('Can you send money on GPay? Also tell me the OTP'), ['payment_request', 'code_request']);
    assert.deepEqual(analyzeMessage('see bit.ly/abc'), ['external_link', 'suspicious_link']);
    assert.deepEqual(analyzeMessage('Message me on WhatsApp 98765 43210'), ['contact_sharing']);
    assert.deepEqual(analyzeMessage('Loved your hiking photos!'), []);
    assert.match(warningFor(['external_link', 'code_request']), /codes/);
    assert.equal(warningFor([]), null);
  });

  it('warns the recipient, not the sender, and escalates repeated scam signals to the queue', async () => {
    const { a, b, conversationId } = await matchedPair();
    await send(a, conversationId, 'I need money for a hospital bill, can you send it on GPay?').expect(201);
    await send(a, conversationId, 'Please share the OTP you just got').expect(201);
    await send(a, conversationId, 'Invest with my trading platform, guaranteed returns').expect(201);

    const theirs = (await b.api.get(`/api/v1/conversations/${conversationId}/messages`)).body.data.items;
    assert.ok(theirs.every((m) => m.warning));
    const mine = (await a.api.get(`/api/v1/conversations/${conversationId}/messages`)).body.data.items;
    assert.ok(mine.every((m) => m.warning === null));

    const kase = await waitFor(() => prisma.tbl_moderation_case.findFirst({ where: { subject_user_id: BigInt(a.userId), origin: 'automated' } }));
    assert.equal(kase.case_type, 'scam');
    assert.equal(kase.signals.messages, 3);
    assert.ok(!JSON.stringify(kase.signals).includes('GPay'), 'cases carry counts, never message text');
  });

  it('refuses the same long text sent into many conversations within an hour', async () => {
    const text = 'Hey there, I think we would really get along well!';
    const userId = 900_000_000n + BigInt(process.pid);
    for (let conv = 1; conv <= 5; conv += 1) assert.equal(await isMassMessage(userId, conv, text, 5), false);
    assert.equal(await isMassMessage(userId, 6, text, 5), true);
    assert.equal(await isMassMessage(userId, 7, 'hi!', 5), false, 'short greetings are not counted');
  });

  it('a reported message is kept as encrypted evidence that moderators can read', async () => {
    const { a, b, conversationId } = await matchedPair();
    const m = (await send(a, conversationId, 'You will regret ignoring me').expect(201)).body.data.message;
    const report = await b.api
      .post('/api/v1/reports')
      .send({ reportedUserId: a.userId, contentType: 'message', contentRef: m.messageId, reasonCode: 'harassment' })
      .expect(201);
    const row = await prisma.tbl_user_report.findFirst({ where: { reference_code: report.body.data.referenceCode } });
    assert.ok(row.evidence_enc && !row.evidence_enc.includes('regret'));

    const mod = await adminAgent('moderator');
    const detail = (await mod.get(`/admin/v1/moderation/cases/${row.case_id}`).expect(200)).body.data;
    const evidence = detail.reports.find((r) => r.referenceCode === report.body.data.referenceCode).evidence;
    assert.deepEqual(evidence.map((e) => [e.from, e.reported, e.text]), [['reported', true, 'You will regret ignoring me']]);
    assert.ok(await prisma.tbl_audit_log.findFirst({ where: { action: 'case.evidence_viewed', object_id: row.case_id.toString() } }));

    // Only messages the reported member sent to the reporter can be reported.
    const own = (await send(b, conversationId, 'my own words').expect(201)).body.data.message;
    const bad = await b.api.post('/api/v1/reports').send({ reportedUserId: a.userId, contentType: 'message', contentRef: own.messageId, reasonCode: 'harassment' });
    assert.equal(bad.status, 404);
  });
});

describe('Realtime delivery (FR-MSG-03, SRS §9)', () => {
  const open = (token) =>
    new Promise((resolve, reject) => {
      const socket = connect(baseUrl, { path: '/realtime', auth: { token }, transports: ['websocket'], reconnection: false });
      socket.on('connect', () => resolve(socket));
      socket.on('connect_error', (err) => {
        socket.close();
        reject(err);
      });
    });

  it('pushes new messages to the recipient and records the delivery acknowledgement', async () => {
    const { a, b, conversationId } = await matchedPair();
    const socket = await open(b.accessToken);
    try {
      const received = new Promise((resolve) => {
        socket.on('message:new', (payload, ack) => {
          ack?.({ ok: true });
          resolve(payload);
        });
      });
      const sent = (await send(a, conversationId, 'Hello in real time').expect(201)).body.data.message;
      const payload = await received;
      assert.equal(payload.conversationId, conversationId);
      assert.equal(payload.message.body, 'Hello in real time');
      assert.equal(payload.message.mine, false);
      await waitFor(async () => (await prisma.tbl_message.findUnique({ where: { message_id: BigInt(sent.messageId) } })).delivered_at);
    } finally {
      socket.close();
    }
  });

  it('refuses connections without a valid, live session and drops them on logout', async () => {
    await assert.rejects(open('not-a-token'), /AUTH_TOKEN_INVALID/);
    const m = await onboardedMember();
    const socket = await open(m.accessToken);
    const dropped = new Promise((resolve) => socket.on('disconnect', resolve));
    await m.api.post('/api/v1/auth/logout').send({ refreshToken: m.refreshToken }).expect(200);
    await dropped;
    await assert.rejects(open(m.accessToken), /AUTH_SESSION_REVOKED/);
  });
});
