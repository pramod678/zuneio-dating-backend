import crypto from 'node:crypto';
import { callsRelayOnly, env, iceStunUrls, turnUrls } from '../../config/env.js';
import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { sealText } from '../../common/crypto.js';
import { badRequest, conflict, forbidden, notFound, tooMany } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { restrictionOf } from '../../middleware/auth.js';
import { deliverToUser, emitToSession, emitToUser, emitToUserExcept } from '../../realtime/socket.js';
import { notify } from '../notifications/notifications.service.js';
import { isBlockedEitherWay } from '../discovery/discovery.service.js';
import { photoUrl } from '../profiles/profile.serializer.js';
import { messageContext } from '../chat/message.codec.js';
import { messageView, participantView } from '../chat/chat.service.js';
import { callOutcome, clock, durationSeconds } from './call.format.js';
import { requireFeature } from '../billing/billing.service.js';

/**
 * In-app voice and video calls (FR-MSG-15).
 *
 * Consent: a call only connects when the other member answers it, every time. No audio or video
 * is exchanged before that: the caller's device sends its offer only after `call:accepted`.
 * Privacy: media flows device-to-device over WebRTC. With CALLS_RELAY_ONLY (the production default)
 * it goes through the TURN relay only and the API strips direct addresses from what it relays, so
 * neither member learns the other's IP address. Phone numbers are never involved. Nothing said or
 * shown on a call is recorded; only who called whom, when and for how long.
 *
 * Realtime events (all through the existing gateway; every write is a REST call):
 *   call:incoming           → callee's devices (acknowledged)   the call, as the callee sees it
 *   call:ringing            → caller's device                    a callee device received it
 *   call:accepted           → caller's device                    send the offer now
 *   call:answered_elsewhere → callee's other devices              stop ringing
 *   call:signal             → the other member's call device      { callId, type, sdp | candidates | micOn/cameraOn }
 *   call:ended              → both members' devices               { callId, status, reason, outcome, durationSeconds }
 */

const LIVE = ['ringing', 'active'];
const LOCK_NAMESPACE = 7_206_015;

const memberCard = {
  include: {
    profile: true,
    media: { where: { is_deleted: false, moderation_status: 'approved' }, orderBy: { display_order: 'asc' }, take: 1 },
  },
};
const withMembers = { caller: memberCard, callee: memberCard };
const involving = (ids) => ({ OR: [{ caller_user_id: { in: ids } }, { callee_user_id: { in: ids } }] });
const kindLabel = (media) => (media === 'video' ? 'Video call' : 'Voice call');

function memberView(u) {
  return {
    userId: u.user_id.toString(),
    displayName: u.profile?.display_name ?? 'Member',
    photoUrl: u.media?.[0] ? photoUrl(u.media[0]) : null,
    verified: Boolean(u.photo_verified_at),
  };
}

/** A call as one of its members sees it, on the device making the request. */
export function callView(call, viewerId, sessionId = null) {
  const outgoing = call.caller_user_id === viewerId;
  const peer = outgoing ? call.callee : call.caller;
  const myDevice = outgoing ? call.caller_session_id : call.callee_session_id;
  const live = LIVE.includes(call.status);
  return {
    callId: call.call_id.toString(),
    conversationId: call.conversation_id.toString(),
    media: call.media,
    status: call.status,
    direction: outgoing ? 'outgoing' : 'incoming',
    peer: peer ? memberView(peer) : null,
    // The device holding the call; the member's other devices see it but cannot join.
    onThisDevice: sessionId != null && myDevice != null && myDevice === BigInt(sessionId),
    canAnswer: !outgoing && call.status === 'ringing',
    createdAt: call.created_date,
    answeredAt: call.answered_at,
    endedAt: call.ended_at,
    endReason: call.end_reason,
    durationSeconds: durationSeconds(call),
    outcome: live ? null : callOutcome(call, viewerId),
  };
}

// ───────────────────────────────────────────────────────── ICE configuration

/**
 * STUN/TURN servers for one member. TURN credentials follow coturn's REST scheme: the username is
 * "<expiry>:<userId>" and the password its HMAC-SHA1 under the shared secret, so they expire on
 * their own and the API never hands out a fixed password.
 */
export function iceConfig(userId, now = Date.now()) {
  const iceServers = [];
  if (iceStunUrls.length) iceServers.push({ urls: iceStunUrls });
  if (turnUrls.length) {
    const expires = Math.floor(now / 1000) + env.TURN_CREDENTIAL_TTL_SECONDS;
    const username = `${expires}:${userId}`;
    const credential = crypto.createHmac('sha1', env.TURN_SECRET).update(username).digest('base64');
    iceServers.push({ urls: turnUrls, username, credential });
  }
  return { iceServers, iceTransportPolicy: callsRelayOnly ? 'relay' : 'all' };
}

/** Calls are on when the kill switch allows it and, in relay-only mode, a TURN server is configured. */
export const callsAvailable = (s) => Boolean(s['calls.enabled']) && (!callsRelayOnly || turnUrls.length > 0);

export async function callConfig(userId) {
  const s = await getSettings();
  const available = callsAvailable(s);
  return {
    available,
    ...(available ? iceConfig(userId) : { iceServers: [], iceTransportPolicy: 'all' }),
    ringSeconds: s['calls.ring_seconds'],
    heartbeatSeconds: s['calls.heartbeat_seconds'],
  };
}

/**
 * Relay-only mode: drops direct (host, server-reflexive, peer-reflexive) candidates so a member's
 * IP address never reaches the other device, even from an app that ignores iceTransportPolicy.
 */
const isRelayCandidate = (c) => / typ relay( |$)/.test(c);

export function scrubSdp(sdp) {
  if (!callsRelayOnly) return sdp;
  return sdp
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('a=candidate:') || isRelayCandidate(line))
    .join('\r\n');
}

/** An offer, answer or candidates as the other phone may have them, or null when nothing of it may be passed on. */
export function passOn(signal) {
  if (signal.type !== 'candidates') return { type: signal.type, sdp: scrubSdp(signal.sdp) };
  const candidates = callsRelayOnly ? signal.candidates.filter((c) => isRelayCandidate(c.candidate)) : signal.candidates;
  return candidates.length ? { type: 'candidates', candidates } : null;
}

// ───────────────────────────────────────────────────────── Lifecycle

async function loadCall(callId, meId) {
  const call = await prisma.tbl_call.findFirst({ where: { call_id: callId, ...involving([meId]) }, include: withMembers });
  if (!call) throw notFound('CALL_NOT_FOUND', 'This call is no longer available');
  return call;
}

/** Adds the call to the chat ("Missed video call", "Voice call · 3:12") on both members' screens. */
async function recordInChat(call) {
  // The callee saw a call they answered or declined; only a missed call stays unread for them.
  const seen = Boolean(call.answered_at) || call.status === 'declined';
  const msg = await prisma.$transaction(async (tx) => {
    const created = await tx.tbl_message.create({
      data: {
        conversation_id: call.conversation_id,
        sender_user_id: call.caller_user_id,
        body_enc: sealText(kindLabel(call.media), messageContext(call.conversation_id)),
        call_id: call.call_id,
        delivered_at: seen ? call.ended_at : null,
        read_at: seen ? call.ended_at : null,
      },
      include: { call: true },
    });
    await tx.tbl_conversation.update({ where: { conversation_id: call.conversation_id }, data: { last_message_at: created.created_date } });
    return created;
  });
  const conversationId = call.conversation_id.toString();
  for (const viewer of [call.caller_user_id, call.callee_user_id]) {
    emitToUser(viewer, 'message:new', { conversationId, message: messageView(msg, viewer, true) });
  }
}

/**
 * Ends a live call once (concurrent hang-ups, timeouts and closures race safely: only the first
 * update wins). `quietly` skips the chat entry and missed-call notice, for calls cut off by a
 * block, unmatch or enforcement.
 */
async function finishCall(call, { status, reason, endedBy = null, quietly = false }) {
  const endedAt = new Date();
  const r = await prisma.tbl_call.updateMany({
    where: { call_id: call.call_id, status: { in: LIVE } },
    data: { status, end_reason: reason, ended_at: endedAt, ended_by: endedBy },
  });
  if (!r.count) return false;
  const done = { ...call, status, end_reason: reason, ended_at: endedAt, ended_by: endedBy };
  for (const viewer of [call.caller_user_id, call.callee_user_id]) {
    emitToUser(viewer, 'call:ended', {
      callId: call.call_id.toString(),
      status,
      reason,
      endedBy: endedBy?.toString() ?? null,
      outcome: callOutcome(done, viewer),
      durationSeconds: durationSeconds(done),
    });
  }
  if (quietly) return true;

  await recordInChat(done).catch((err) => logger.error({ err, callId: call.call_id.toString() }, 'call chat entry failed'));
  if (!done.answered_at && (status === 'missed' || status === 'cancelled')) {
    const conv = await prisma.tbl_conversation.findUnique({ where: { conversation_id: call.conversation_id }, select: { muted_user_ids: true } });
    if (conv && !conv.muted_user_ids.includes(call.callee_user_id)) {
      // Generic wording, like message notices: lock screens never say who called (FR-NOTIF-03).
      await notify(call.callee_user_id, {
        category: 'message',
        title: 'Missed call',
        body: 'You missed a call from a match.',
        deepLink: `zuneio://chat/${call.conversation_id}`,
        replaceUnread: true,
      }).catch((err) => logger.warn({ err }, 'missed call notice failed'));
    }
  }
  return true;
}

/** Ends calls nobody answered in time and calls whose devices went silent. */
async function expireStale(where) {
  const s = await getSettings();
  const now = Date.now();
  const ringCutoff = new Date(now - s['calls.ring_seconds'] * 1000);
  const silentCutoff = new Date(now - s['calls.stale_seconds'] * 1000);
  const stale = await prisma.tbl_call.findMany({
    where: {
      AND: [
        where,
        {
          OR: [
            { status: 'ringing', created_date: { lt: ringCutoff } },
            { status: 'active', OR: [{ caller_seen_at: { lt: silentCutoff } }, { callee_seen_at: { lt: silentCutoff } }] },
          ],
        },
      ],
    },
  });
  for (const call of stale) {
    await finishCall(call, call.status === 'ringing' ? { status: 'missed', reason: 'no_answer' } : { status: 'ended', reason: 'connection_lost' });
  }
}

const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Places a call in an open conversation. The other member's devices ring until they answer or decline. */
export async function startCall(user, sessionId, { conversationId, media }) {
  const s = await getSettings();
  if (!callsAvailable(s)) throw forbidden('CALL_UNAVAILABLE', 'Calls are not available right now.');
  const meId = user.user_id;
  // The caller's plan decides; anyone can answer.
  await requireFeature(
    meId,
    media === 'video' ? 'videoCalls' : 'voiceCalls',
    media === 'video' ? 'Video calls are included with our paid plans. Upgrade to start one.' : 'Voice calls are included with our paid plans. Upgrade to start one.',
  );
  const { other } = await participantView(meId, conversationId);
  if (await isBlockedEitherWay(meId, other.user_id)) throw notFound();
  const name = other.profile?.display_name ?? 'They';
  if (other.account_status !== 'active' || restrictionOf(other)) {
    throw conflict('CALL_PEER_UNAVAILABLE', `${name} can't take calls right now. Send a message instead.`);
  }

  await consume(`call:start:${meId}`, s['calls.starts_per_hour'], 3600, 'CALL_RATE_LIMITED', 'You have started a lot of calls. Try again a little later.');
  // Repeated unanswered calls to one person are a pressure tactic: after a few, suggest a message.
  const unanswered = await prisma.tbl_call.count({
    where: {
      caller_user_id: meId,
      callee_user_id: other.user_id,
      answered_at: null,
      status: { in: ['missed', 'declined', 'cancelled'] },
      created_date: { gt: new Date(Date.now() - 3_600_000) },
    },
  });
  if (unanswered >= s['calls.unanswered_per_member_per_hour']) {
    throw tooMany('CALL_TRY_LATER', `${name} hasn't picked up. Send a message, or try calling again later.`, 3600);
  }

  const pair = [meId, other.user_id].sort(byId);
  await expireStale(involving(pair));
  const call = await prisma.$transaction(async (tx) => {
    // Both members locked in a fixed order: at most one live call per member, without deadlocks.
    for (const id of pair) await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NAMESPACE}::int, ${Number(id % 2147483647n)}::int)`;
    const live = await tx.tbl_call.findFirst({ where: { status: { in: LIVE }, ...involving(pair) } });
    if (live) {
      const mine = live.caller_user_id === meId || live.callee_user_id === meId;
      throw conflict(mine ? 'CALL_ALREADY_ACTIVE' : 'CALL_PEER_BUSY', mine ? 'You are already on a call.' : `${name} is on another call. Try again in a little while.`);
    }
    return tx.tbl_call.create({
      data: {
        conversation_id: conversationId,
        caller_user_id: meId,
        callee_user_id: other.user_id,
        media,
        caller_session_id: BigInt(sessionId),
      },
      include: withMembers,
    });
  });

  deliverToUser(other.user_id, 'call:incoming', callView(call, other.user_id))
    .then((acks) => {
      if (acks) emitToSession(sessionId, 'call:ringing', { callId: call.call_id.toString() });
    })
    .catch((err) => logger.warn({ err }, 'call ring delivery failed'));
  // Ends an unanswered call on time; expireStale catches it too if this instance stops first.
  setTimeout(() => expireStale({ call_id: call.call_id }).catch((err) => logger.warn({ err }, 'call ring timeout failed')), s['calls.ring_seconds'] * 1000 + 500).unref();
  return callView(call, meId, sessionId);
}

/** Answers on this device. The caller's device then sends its offer. */
export async function acceptCall(user, sessionId, callId) {
  const meId = user.user_id;
  await expireStale({ call_id: callId });
  const call = await loadCall(callId, meId);
  if (call.callee_user_id !== meId) throw forbidden('CALL_NOT_YOURS', 'Only the person being called can answer.');
  if (call.status === 'active') throw conflict('CALL_ANSWERED_ELSEWHERE', 'You answered this call on another device.');
  if (call.status !== 'ringing') throw conflict('CALL_ENDED', 'This call has ended.');

  const now = new Date();
  const r = await prisma.tbl_call.updateMany({
    where: { call_id: callId, status: 'ringing' },
    data: { status: 'active', callee_session_id: BigInt(sessionId), answered_at: now, callee_seen_at: now, caller_seen_at: now },
  });
  if (!r.count) throw conflict('CALL_ENDED', 'This call has ended.');
  const active = { ...call, status: 'active', callee_session_id: BigInt(sessionId), answered_at: now, callee_seen_at: now, caller_seen_at: now };
  emitToSession(call.caller_session_id, 'call:accepted', callView(active, call.caller_user_id, call.caller_session_id));
  emitToUserExcept(meId, sessionId, 'call:answered_elsewhere', { callId: callId.toString() });
  return callView(active, meId, sessionId);
}

export async function declineCall(user, sessionId, callId) {
  const meId = user.user_id;
  const call = await loadCall(callId, meId);
  if (call.callee_user_id !== meId) throw forbidden('CALL_NOT_YOURS', 'Only the person being called can decline.');
  if (call.status === 'active') throw conflict('CALL_ANSWERED_ELSEWHERE', 'This call is already connected.');
  if (call.status === 'ringing') await finishCall(call, { status: 'declined', reason: 'declined', endedBy: meId });
  return callView(await loadCall(callId, meId), meId, sessionId);
}

/** Hangs up from either side; while ringing this cancels (caller) or declines (callee). Repeating it is harmless. */
export async function endCall(user, sessionId, callId, { reason = 'hangup' } = {}) {
  const meId = user.user_id;
  const call = await loadCall(callId, meId);
  if (call.status === 'ringing') {
    const caller = call.caller_user_id === meId;
    await finishCall(call, caller ? { status: 'cancelled', reason: 'cancelled', endedBy: meId } : { status: 'declined', reason: 'declined', endedBy: meId });
  } else if (call.status === 'active') {
    await finishCall(call, { status: 'ended', reason, endedBy: meId });
  }
  return callView(await loadCall(callId, meId), meId, sessionId);
}

/** Loads a connected call for the device on it; signalling from any other device is refused. */
async function callOnThisDevice(meId, sessionId, callId) {
  const call = await prisma.tbl_call.findFirst({ where: { call_id: callId, ...involving([meId]) } });
  if (!call) throw notFound('CALL_NOT_FOUND', 'This call is no longer available');
  const outgoing = call.caller_user_id === meId;
  const myDevice = outgoing ? call.caller_session_id : call.callee_session_id;
  return { call, outgoing, onThisDevice: myDevice === BigInt(sessionId) };
}

const seenNow = (outgoing) => (outgoing ? { caller_seen_at: new Date() } : { callee_seen_at: new Date() });

/** Relays an offer, answer, ICE candidates or mic/camera state to the other device on the call. */
export async function relaySignal(user, sessionId, callId, signal) {
  const meId = user.user_id;
  const { call, outgoing, onThisDevice } = await callOnThisDevice(meId, sessionId, callId);
  if (call.status !== 'active') throw conflict('CALL_NOT_ACTIVE', 'This call is not connected.');
  if (!onThisDevice) throw forbidden('CALL_OTHER_DEVICE', 'This call is on another device.');
  await consume(`call:signal:${callId}:${meId}`, 300, 60, 'CALL_SIGNAL_LIMIT', 'Too many call updates');

  const passed = signal.type === 'state' ? { type: 'state', micOn: signal.micOn, cameraOn: signal.cameraOn } : passOn(signal);
  if (!passed) return { relayed: 0 };
  const payload = { callId: callId.toString(), ...passed };

  await prisma.tbl_call.update({ where: { call_id: callId }, data: seenNow(outgoing) });
  emitToSession(outgoing ? call.callee_session_id : call.caller_session_id, 'call:signal', payload);
  return { relayed: payload.candidates?.length ?? 1 };
}

/** Keeps a call alive. The answer tells a device whose call ended while it was away to hang up. */
export async function heartbeat(user, sessionId, callId) {
  const meId = user.user_id;
  const { call, outgoing, onThisDevice } = await callOnThisDevice(meId, sessionId, callId);
  if (LIVE.includes(call.status) && onThisDevice) {
    await prisma.tbl_call.updateMany({ where: { call_id: callId, status: { in: LIVE } }, data: seenNow(outgoing) });
  }
  await expireStale({ call_id: callId });
  const fresh = await prisma.tbl_call.findUnique({ where: { call_id: callId } });
  return { callId: callId.toString(), status: fresh.status };
}

/** The member's live call, if any: lets a device that missed the realtime event show it on resume. */
export async function activeCall(user, sessionId) {
  const meId = user.user_id;
  await expireStale(involving([meId]));
  const call = await prisma.tbl_call.findFirst({ where: { status: { in: LIVE }, ...involving([meId]) }, include: withMembers, orderBy: { call_id: 'desc' } });
  return call ? callView(call, meId, sessionId) : null;
}

export async function getCall(user, sessionId, callId) {
  return callView(await loadCall(callId, user.user_id), user.user_id, sessionId);
}

// ───────────────────────────────────────────────────────── Closures, safety and data rights

/** A block or unmatch hangs up any call between the two members at once. */
export async function endCallsInConversation(conversationId, reason = 'closed') {
  const live = await prisma.tbl_call.findMany({ where: { conversation_id: conversationId, status: { in: LIVE } } });
  for (const call of live) await finishCall(call, { status: 'ended', reason, quietly: true });
}

/** Restriction, suspension, ban, deactivation or deletion ends the member's calls. */
export async function endCallsForUser(userId, reason = 'restricted') {
  const live = await prisma.tbl_call.findMany({ where: { status: { in: LIVE }, ...involving([BigInt(userId)]) } });
  for (const call of live) await finishCall(call, { status: 'ended', reason, quietly: true });
}

/**
 * Evidence for a report made from a call: what happened, never what was said or shown (nothing
 * is recorded). The reporter must have been on the call with the reported member.
 */
export async function callEvidence(reporterId, reportedId, callRef) {
  if (!/^\d{1,19}$/.test(callRef ?? '')) throw badRequest('SAFE_INVALID_CONTENT', 'Choose the call to report');
  const call = await prisma.tbl_call.findFirst({
    where: {
      call_id: BigInt(callRef),
      OR: [
        { caller_user_id: reporterId, callee_user_id: reportedId },
        { caller_user_id: reportedId, callee_user_id: reporterId },
      ],
    },
  });
  if (!call) throw badRequest('SAFE_INVALID_CONTENT', 'Choose the call to report');
  // Same shape as message evidence, so the moderation console lists it the same way.
  const from = call.caller_user_id === reportedId ? 'reported' : 'reporter';
  const lasted = call.answered_at ? Math.round(((call.ended_at ?? new Date()) - call.answered_at) / 1000) : null;
  const outcome = lasted == null ? 'not answered' : `answered, ${call.ended_at ? 'lasted' : 'in progress for'} ${clock(lasted)}`;
  return [
    {
      messageId: `call-${call.call_id}`,
      from,
      reported: true,
      sentAt: call.created_date.toISOString(),
      text: `${kindLabel(call.media)} placed by the ${from === 'reported' ? 'reported member' : 'reporter'}, ${outcome}. Calls are not recorded: this is the call record only.`,
    },
  ];
}

/** The member's call history for a data export (FR-ACC-03): other members appear as IDs only. */
export async function callsForExport(userId) {
  const rows = await prisma.tbl_call.findMany({ where: involving([userId]), orderBy: { call_id: 'asc' } });
  return rows.map((c) => ({
    direction: c.caller_user_id === userId ? 'outgoing' : 'incoming',
    memberId: (c.caller_user_id === userId ? c.callee_user_id : c.caller_user_id).toString(),
    media: c.media,
    outcome: LIVE.includes(c.status) ? 'in_progress' : callOutcome(c, userId),
    startedAt: c.created_date,
    answeredAt: c.answered_at,
    endedAt: c.ended_at,
    durationSeconds: durationSeconds(c),
  }));
}
