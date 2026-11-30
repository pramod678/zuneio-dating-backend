import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { io as connect } from 'socket.io-client';
import { adminAgent, api, baseUrl, matchedPair, onboardedMember, prisma, registerMember, waitFor } from './helpers.js';
import { invalidateSettings } from '../src/common/settings.js';

const V1 = '/api/v1';

function open(token) {
  return new Promise((resolve, reject) => {
    const socket = connect(baseUrl, { path: '/realtime', auth: { token }, transports: ['websocket'], reconnection: false });
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', (err) => {
      socket.close();
      reject(err);
    });
  });
}

/** Resolves with the next `event` on the socket (acknowledging it when asked). */
const next = (socket, event, timeoutMs = 3000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${event} within ${timeoutMs} ms`)), timeoutMs);
    socket.once(event, (payload, ack) => {
      clearTimeout(timer);
      ack?.({ ok: true });
      resolve(payload);
    });
  });

/** Records every event of one kind, for asserting what did *not* arrive. */
const record = (socket, event) => {
  const seen = [];
  socket.on(event, (payload, ack) => {
    ack?.({ ok: true });
    seen.push(payload);
  });
  return seen;
};

async function setSetting(key, value) {
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value }, update: { value } });
  invalidateSettings();
}
async function resetSetting(key) {
  await prisma.tbl_app_setting.deleteMany({ where: { setting_key: key } });
  invalidateSettings();
}

const startCall = (member, conversationId, media = 'video') => member.api.post(`${V1}/calls`).send({ conversationId, media });
const lastChatEntry = async (member, conversationId) => (await member.api.get(`${V1}/conversations/${conversationId}/messages`).expect(200)).body.data.items[0];

const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';

describe('Voice and video calls (FR-MSG-15)', () => {
  it('rings, connects only after the other member answers, relays signalling to the answering device and logs the call in the chat', async () => {
    const { a, b, conversationId } = await matchedPair();
    const aSocket = await open(a.accessToken);
    const bSocket = await open(b.accessToken);
    // The same member signed in on a second phone.
    const bPhone2 = await registerMember({ phone: b.phone });
    const bSocket2 = await open(bPhone2.accessToken);
    try {
      const incoming = next(bSocket, 'call:incoming');
      const incoming2 = next(bSocket2, 'call:incoming');
      const ringing = next(aSocket, 'call:ringing');
      const placed = (await startCall(a, conversationId).expect(201)).body.data;
      assert.equal(placed.status, 'ringing');
      assert.equal(placed.direction, 'outgoing');
      assert.equal(placed.media, 'video');
      assert.equal(placed.peer.userId, b.userId);
      assert.equal(placed.onThisDevice, true);

      const ring = await incoming;
      await incoming2;
      assert.equal(ring.callId, placed.callId);
      assert.equal(ring.direction, 'incoming');
      assert.equal(ring.canAnswer, true);
      assert.equal(ring.peer.userId, a.userId);
      assert.equal(ring.peer.displayName, 'Test');
      assert.equal(JSON.stringify(ring).includes(a.phone), false, 'the caller’s phone number is never sent');
      assert.equal((await ringing).callId, placed.callId);

      // No media before consent: nothing can be signalled while the call is only ringing.
      const early = await a.api.post(`${V1}/calls/${placed.callId}/signal`).send({ type: 'offer', sdp: OFFER }).expect(409);
      assert.equal(early.body.error.code, 'CALL_NOT_ACTIVE');
      assert.equal((await a.api.post(`${V1}/calls/${placed.callId}/accept`).expect(403)).body.error.code, 'CALL_NOT_YOURS');

      // A device that missed the realtime event finds the call on resume.
      const active = (await b.api.get(`${V1}/calls/active`).expect(200)).body.data.call;
      assert.equal(active.callId, placed.callId);
      assert.equal(active.canAnswer, true);

      const accepted = next(aSocket, 'call:accepted');
      const elsewhere = next(bSocket2, 'call:answered_elsewhere');
      const answered = (await b.api.post(`${V1}/calls/${placed.callId}/accept`).expect(200)).body.data;
      assert.equal(answered.status, 'active');
      assert.equal(answered.onThisDevice, true);
      assert.equal((await accepted).callId, placed.callId);
      assert.equal((await elsewhere).callId, placed.callId);
      const onPhone2 = (await api(bPhone2.accessToken).get(`${V1}/calls/active`).expect(200)).body.data.call;
      assert.equal(onPhone2.onThisDevice, false);
      assert.equal(onPhone2.canAnswer, false);

      // Signalling goes to the answering device only, never to the member's other phone.
      const onOtherPhone = record(bSocket2, 'call:signal');
      const offer = next(bSocket, 'call:signal');
      await a.api.post(`${V1}/calls/${placed.callId}/signal`).send({ type: 'offer', sdp: OFFER }).expect(200);
      assert.deepEqual(await offer, { callId: placed.callId, type: 'offer', sdp: OFFER });
      const answer = next(aSocket, 'call:signal');
      await b.api.post(`${V1}/calls/${placed.callId}/signal`).send({ type: 'answer', sdp: OFFER }).expect(200);
      assert.equal((await answer).type, 'answer');
      const ice = next(aSocket, 'call:signal');
      const candidate = { candidate: 'candidate:1 1 udp 2122260223 192.168.1.5 54321 typ host', sdpMid: '0', sdpMLineIndex: 0 };
      await b.api.post(`${V1}/calls/${placed.callId}/signal`).send({ type: 'candidates', candidates: [candidate] }).expect(200);
      assert.deepEqual((await ice).candidates, [candidate]);
      const state = next(bSocket, 'call:signal');
      await a.api.post(`${V1}/calls/${placed.callId}/signal`).send({ type: 'state', micOn: false, cameraOn: true }).expect(200);
      assert.deepEqual(await state, { callId: placed.callId, type: 'state', micOn: false, cameraOn: true });
      const fromPhone2 = await api(bPhone2.accessToken).post(`${V1}/calls/${placed.callId}/signal`).send({ type: 'answer', sdp: OFFER }).expect(403);
      assert.equal(fromPhone2.body.error.code, 'CALL_OTHER_DEVICE');
      assert.equal(onOtherPhone.length, 0);
      assert.equal((await b.api.post(`${V1}/calls/${placed.callId}/heartbeat`).expect(200)).body.data.status, 'active');

      // Either side hangs up; both are told, and the call shows in the chat for both.
      await prisma.tbl_call.update({ where: { call_id: BigInt(placed.callId) }, data: { answered_at: new Date(Date.now() - 95_000) } });
      const endedA = next(aSocket, 'call:ended');
      const endedB = next(bSocket, 'call:ended');
      const ended = (await b.api.post(`${V1}/calls/${placed.callId}/end`).send({}).expect(200)).body.data;
      assert.equal(ended.status, 'ended');
      assert.equal(ended.endReason, 'hangup');
      assert.equal(ended.outcome, 'completed');
      assert.ok(ended.durationSeconds >= 95);
      assert.equal((await endedA).outcome, 'completed');
      assert.equal((await endedB).endedBy, b.userId);
      await b.api.post(`${V1}/calls/${placed.callId}/end`).send({}).expect(200); // hanging up twice is harmless
      assert.equal((await b.api.get(`${V1}/calls/active`).expect(200)).body.data.call, null);

      const forA = await lastChatEntry(a, conversationId);
      const forB = await lastChatEntry(b, conversationId);
      assert.match(forA.body, /^Video call · 1:3\d$/);
      assert.equal(forA.call.outcome, 'completed');
      assert.equal(forB.body, forA.body);
      assert.equal(forB.mine, false);
      assert.equal(forB.warning, null);
      const inbox = (await b.api.get(`${V1}/conversations`).expect(200)).body.data;
      const row = inbox.items.find((c) => c.conversationId === conversationId);
      assert.match(row.lastMessage.preview, /^Video call/);
      assert.equal(row.unreadCount, 0, 'an answered call is not an unread message');
    } finally {
      for (const s of [aSocket, bSocket, bSocket2]) s.close();
    }
  });

  it('words declined, missed and cancelled calls for each side and only tells the callee about missed ones', async () => {
    const { a, b, conversationId } = await matchedPair();

    // Declined: the caller only sees "No answer".
    const declined = (await startCall(a, conversationId, 'audio').expect(201)).body.data;
    const d = (await b.api.post(`${V1}/calls/${declined.callId}/decline`).expect(200)).body.data;
    assert.equal(d.status, 'declined');
    assert.equal(d.outcome, 'declined');
    assert.equal((await a.api.get(`${V1}/calls/${declined.callId}`).expect(200)).body.data.outcome, 'no_answer');
    assert.equal((await lastChatEntry(a, conversationId)).body, 'Voice call · No answer');
    assert.equal((await lastChatEntry(b, conversationId)).body, 'Declined voice call');
    assert.equal(await prisma.tbl_notification.count({ where: { user_id: BigInt(b.userId), title: 'Missed call' } }), 0);

    // Cancelled by the caller while ringing: a missed call for the callee.
    const cancelled = (await startCall(a, conversationId).expect(201)).body.data;
    assert.equal((await a.api.post(`${V1}/calls/${cancelled.callId}/end`).send({}).expect(200)).body.data.status, 'cancelled');
    assert.equal((await lastChatEntry(a, conversationId)).body, 'Cancelled video call');
    const missedEntry = await lastChatEntry(b, conversationId);
    assert.equal(missedEntry.body, 'Missed video call');
    assert.equal(missedEntry.call.outcome, 'missed');
    assert.equal(await prisma.tbl_notification.count({ where: { user_id: BigInt(b.userId), title: 'Missed call' } }), 1);
    const inbox = (await b.api.get(`${V1}/conversations`).expect(200)).body.data;
    assert.equal(inbox.items.find((c) => c.conversationId === conversationId).unreadCount, 1, 'a missed call stays unread');

    // Not answered in time.
    await setSetting('calls.ring_seconds', 1);
    try {
      const unanswered = (await startCall(b, conversationId, 'audio').expect(201)).body.data;
      await waitFor(async () => (await prisma.tbl_call.findUnique({ where: { call_id: BigInt(unanswered.callId) } })).status === 'missed', { timeoutMs: 4000 });
      const view = (await b.api.get(`${V1}/calls/${unanswered.callId}`).expect(200)).body.data;
      assert.equal(view.endReason, 'no_answer');
      assert.equal(view.outcome, 'no_answer');
      assert.equal((await lastChatEntry(a, conversationId)).body, 'Missed voice call');
      assert.equal((await a.api.post(`${V1}/calls/${unanswered.callId}/accept`).expect(409)).body.error.code, 'CALL_ENDED');
    } finally {
      await resetSetting('calls.ring_seconds');
    }
  });

  it('allows one call at a time per member and limits unanswered calls to the same person', async () => {
    const { a, b, conversationId } = await matchedPair();
    const c = await onboardedMember();
    await c.api.post(`${V1}/discovery/action`).send({ targetUserId: b.userId, action: 'like' }).expect(200);
    const cb = (await b.api.post(`${V1}/discovery/action`).send({ targetUserId: c.userId, action: 'like' }).expect(200)).body.data.match;

    const first = (await startCall(a, conversationId).expect(201)).body.data;
    assert.equal((await startCall(c, cb.conversationId).expect(409)).body.error.code, 'CALL_PEER_BUSY');
    assert.equal((await startCall(a, conversationId).expect(409)).body.error.code, 'CALL_ALREADY_ACTIVE');
    await a.api.post(`${V1}/calls/${first.callId}/end`).send({}).expect(200);

    // Three unanswered calls in an hour (the first was cancelled): then suggest a message instead.
    for (let i = 0; i < 2; i += 1) {
      const call = (await startCall(a, conversationId, 'audio').expect(201)).body.data;
      await b.api.post(`${V1}/calls/${call.callId}/decline`).expect(200);
    }
    const limited = await startCall(a, conversationId, 'audio').expect(429);
    assert.equal(limited.body.error.code, 'CALL_TRY_LATER');
    // The other member can still call.
    const back = (await startCall(b, conversationId, 'audio').expect(201)).body.data;
    await b.api.post(`${V1}/calls/${back.callId}/end`).send({}).expect(200);
  });

  it('keeps calls between the two members: strangers, closed chats and unavailable members cannot be called', async () => {
    const { a, b, conversationId } = await matchedPair();
    const stranger = await onboardedMember();
    await startCall(stranger, conversationId).expect(404);
    const call = (await startCall(a, conversationId).expect(201)).body.data;
    await stranger.api.get(`${V1}/calls/${call.callId}`).expect(404);
    await stranger.api.post(`${V1}/calls/${call.callId}/accept`).expect(404);
    await a.api.post(`${V1}/calls/${call.callId}/end`).send({}).expect(200);

    // A deactivated member can't be called.
    await b.api.post(`${V1}/me/account/deactivate`).send({}).expect(200);
    assert.equal((await startCall(a, conversationId).expect(409)).body.error.code, 'CALL_PEER_UNAVAILABLE');
  });

  it('hangs up at once when either member blocks, deactivates or is restricted, without a chat entry or notice', async () => {
    const { a, b, conversationId } = await matchedPair();
    const aSocket = await open(a.accessToken);
    try {
      const call = (await startCall(a, conversationId).expect(201)).body.data;
      await b.api.post(`${V1}/calls/${call.callId}/accept`).expect(200);
      const ended = next(aSocket, 'call:ended');
      await b.api.post(`${V1}/users/${a.userId}/block`).expect(200);
      const e = await ended;
      assert.equal(e.reason, 'closed');
      assert.equal((await prisma.tbl_call.findUnique({ where: { call_id: BigInt(call.callId) } })).status, 'ended');
      assert.equal(await prisma.tbl_message.count({ where: { call_id: BigInt(call.callId) } }), 0);
    } finally {
      aSocket.close();
    }

    const pair = await matchedPair();
    const live = (await startCall(pair.a, pair.conversationId, 'audio').expect(201)).body.data;
    await pair.a.api.post(`${V1}/me/account/deactivate`).send({}).expect(200);
    assert.equal((await prisma.tbl_call.findUnique({ where: { call_id: BigInt(live.callId) } })).end_reason, 'closed');

    const third = await matchedPair();
    const restricted = (await startCall(third.a, third.conversationId).expect(201)).body.data;
    await third.b.api.post(`${V1}/calls/${restricted.callId}/accept`).expect(200);
    const { issueEnforcement } = await import('../src/modules/admin/enforcement.service.js');
    const { ROLES } = await import('../src/modules/admin/permissions.js');
    await adminAgent('super_admin');
    const admin = await prisma.tbl_admin_user.findFirst({ where: { status: 'active' }, orderBy: { admin_id: 'asc' } });
    const permissions = new Set(ROLES.super_admin.permissions);
    await issueEnforcement({ admin, permissions, userId: BigInt(third.a.userId), actionType: 'temporary_restriction', reasonCode: 'harassment', durationHours: 24 });
    const after = await prisma.tbl_call.findUnique({ where: { call_id: BigInt(restricted.callId) } });
    assert.equal(after.status, 'ended');
    assert.equal(after.end_reason, 'restricted');
    // A restricted member can still hang up and look at a call, but cannot place one.
    await third.a.api.post(`${V1}/calls/${restricted.callId}/end`).send({}).expect(200);
    assert.equal((await startCall(third.a, third.conversationId).expect(403)).body.error.code, 'ACCOUNT_RESTRICTED');
  });

  it('ends a call whose devices go silent', async () => {
    const { a, b, conversationId } = await matchedPair();
    const call = (await startCall(a, conversationId, 'audio').expect(201)).body.data;
    await b.api.post(`${V1}/calls/${call.callId}/accept`).expect(200);
    await prisma.tbl_call.update({ where: { call_id: BigInt(call.callId) }, data: { callee_seen_at: new Date(Date.now() - 120_000) } });
    assert.equal((await a.api.post(`${V1}/calls/${call.callId}/heartbeat`).expect(200)).body.data.status, 'ended');
    assert.equal((await prisma.tbl_call.findUnique({ where: { call_id: BigInt(call.callId) } })).end_reason, 'connection_lost');
  });

  it('lets a member report the person they are on a call with, from the call record only', async () => {
    const { a, b, conversationId } = await matchedPair();
    const other = await matchedPair();
    const call = (await startCall(a, conversationId).expect(201)).body.data;
    await b.api.post(`${V1}/calls/${call.callId}/accept`).expect(200);

    const report = (r) => b.api.post(`${V1}/reports`).send({ reportedUserId: a.userId, contentType: 'call', contentRef: r, reasonCode: 'harassment', details: 'Was abusive on the call' });
    // Not a call between these two.
    const otherCall = (await startCall(other.a, other.conversationId).expect(201)).body.data;
    assert.equal((await report(otherCall.callId).expect(400)).body.error.code, 'SAFE_INVALID_CONTENT');

    const made = (await report(call.callId).expect(201)).body.data;
    const row = await prisma.tbl_user_report.findUnique({ where: { reference_code: made.referenceCode } });
    assert.equal(row.content_type, 'call');
    assert.equal(row.content_ref, call.callId);
    const { openText } = await import('../src/common/crypto.js');
    const { evidenceContext } = await import('../src/modules/safety/safety.service.js');
    const [entry] = JSON.parse(openText(row.evidence_enc, evidenceContext(row.reference_code)));
    assert.equal(entry.from, 'reported');
    assert.match(entry.text, /^Video call placed by the reported member, answered, in progress for 0:0\d\. Calls are not recorded/);

    // Reporting with "also block" ends the call.
    const c2 = await matchedPair();
    const live = (await startCall(c2.a, c2.conversationId, 'audio').expect(201)).body.data;
    await c2.b.api.post(`${V1}/calls/${live.callId}/accept`).expect(200);
    await c2.b.api.post(`${V1}/reports`).send({ reportedUserId: c2.a.userId, contentType: 'call', contentRef: live.callId, reasonCode: 'harassment', alsoBlock: true }).expect(201);
    assert.equal((await prisma.tbl_call.findUnique({ where: { call_id: BigInt(live.callId) } })).status, 'ended');
  });

  it('can be switched off, and says so in the app config', async () => {
    const { a, conversationId } = await matchedPair();
    assert.equal((await api().get(`${V1}/config`).expect(200)).body.data.features.calls, true);
    await setSetting('calls.enabled', 0);
    try {
      assert.equal((await api().get(`${V1}/config`).expect(200)).body.data.features.calls, false);
      assert.equal((await a.api.get(`${V1}/calls/config`).expect(200)).body.data.available, false);
      assert.equal((await startCall(a, conversationId).expect(403)).body.error.code, 'CALL_UNAVAILABLE');
    } finally {
      await resetSetting('calls.enabled');
    }
    const config = (await a.api.get(`${V1}/calls/config`).expect(200)).body.data;
    assert.equal(config.available, true);
    assert.equal(config.iceTransportPolicy, 'all', 'direct connections are allowed outside production unless relay-only is set');
    assert.ok(config.ringSeconds > 0 && config.heartbeatSeconds > 0);
  });

  describe('relay-only mode (production default)', () => {
    // env is read once at start-up, so this runs the service in a child process with TURN configured.
    const exec = promisify(execFile);
    const secret = 'turn-test-secret-0123456789abcdef0123';
    let out;
    before(async () => {
      const script = `
        const { iceConfig, scrubSdp, callsAvailable } = await import('./src/modules/calls/calls.service.js');
        const sdp = ['v=0', 'a=candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host', 'a=candidate:2 1 udp 1686052607 203.0.113.9 50001 typ srflx raddr 0.0.0.0 rport 0', 'a=candidate:3 1 udp 41885439 198.51.100.7 3478 typ relay raddr 0.0.0.0 rport 0', 'a=mid:0'].join('\\r\\n');
        console.log(JSON.stringify({ ice: iceConfig(42n, 1_800_000_000_000), sdp: scrubSdp(sdp), available: callsAvailable({ 'calls.enabled': 1 }) }));
        process.exit(0);
      `;
      const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, TURN_URLS: 'turn:turn.example.test:3478?transport=udp,turns:turn.example.test:5349', TURN_SECRET: secret, ICE_STUN_URLS: 'stun:turn.example.test:3478', CALLS_RELAY_ONLY: 'true' },
      });
      out = JSON.parse(stdout.trim().split('\n').at(-1));
    });

    it('issues short-lived TURN credentials and relay-only ICE', () => {
      assert.equal(out.available, true);
      assert.equal(out.ice.iceTransportPolicy, 'relay');
      const [stun, turn] = out.ice.iceServers;
      assert.deepEqual(stun, { urls: ['stun:turn.example.test:3478'] });
      assert.deepEqual(turn.urls, ['turn:turn.example.test:3478?transport=udp', 'turns:turn.example.test:5349']);
      const [expires, user] = turn.username.split(':');
      assert.equal(user, '42');
      assert.equal(Number(expires), 1_800_000_000 + 6 * 3600);
      assert.equal(turn.credential, crypto.createHmac('sha1', secret).update(turn.username).digest('base64'));
    });

    it('strips direct addresses from relayed session descriptions', () => {
      assert.doesNotMatch(out.sdp, /192\.168\.1\.5|203\.0\.113\.9/);
      assert.match(out.sdp, /typ relay/);
      assert.match(out.sdp, /a=mid:0/);
    });

    it('refuses to start without a TURN secret', async () => {
      await assert.rejects(
        exec(process.execPath, ['--input-type=module', '-e', "await import('./src/config/env.js')"], { env: { ...process.env, TURN_URLS: 'turn:x.test:3478', TURN_SECRET: '' } }),
        (err) => /TURN_SECRET: required when TURN_URLS is set/.test(err.stderr),
      );
    });
  });

  after(async () => {
    await prisma.tbl_app_setting.deleteMany({ where: { setting_key: { startsWith: 'calls.' } } });
    invalidateSettings();
  });
});
