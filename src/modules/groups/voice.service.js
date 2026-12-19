import crypto from 'node:crypto';
import { conflict, forbidden, notFound } from '../../common/errors.js';
import { countToday } from '../../common/dayCount.js';
import { logger } from '../../common/logger.js';
import { prisma } from '../../common/prisma.js';
import { consume } from '../../common/rateLimit.js';
import { redis } from '../../common/redis.js';
import { getSettings } from '../../common/settings.js';
import { emitToSession, emitToUser } from '../../realtime/socket.js';
import { entitlementsFor, requireFeature } from '../billing/billing.service.js';
import { activeCall, callsAvailable, iceConfig, passOn } from '../calls/calls.service.js';
import { notify } from '../notifications/notifications.service.js';
import { groupLink } from './groupMessages.service.js';
import { groupFor, joinedOf, withMembers } from './groups.common.js';

/**
 * A voice room for the people in a group: whoever is in it hears the others. The sound goes from phone to phone, as
 * in calls and under the same rule about addresses (CALLS_RELAY_ONLY), so there is no media server, nothing is
 * recorded, and a room has space for a few. The server remembers who is in it, in Redis only, and passes on what two
 * phones need to connect. Of two people the one who came later offers.
 *
 * Realtime: voice:state → everyone in the group { groupId, rev, people: [{ userId, key, joinedAt, mic }] }; a lower `rev` is older
 *           voice:signal → one phone in the room { groupId, from, key, n, type, sdp | candidates }
 */
/** Nobody came or said a word for this long: forgotten. */
const KEEP_SECONDS = 600;
/** Apps say they are there every 20 seconds. */
export const HERE_SECONDS = 20;
const HERE_MS = 50_000;
/** The others are told that someone is talking at most this often. */
const TELL_SECONDS = 3600;

const keyOf = (groupId) => `voice:${groupId}`;
/** Goes up with every change, so a phone can tell which of two answers is the newer one. Outlasts the room. */
const revKey = (groupId) => `voice:rev:${groupId}`;
const REV_SECONDS = 86_400;
/** Which room a member is in: one at a time. */
const inKey = (userId) => `voice:in:${userId}`;

const isOn = (s) => s['groups.voice_enabled'] === 1 && callsAvailable(s);
const full = (s) => conflict('VOICE_FULL', `The voice room is full. It has space for ${s['groups.voice_max']}.`);
const notIn = () => conflict('VOICE_NOT_IN', 'You’re not in this voice room any more');

/** userId → { s: session, k: key of this visit, j: joined, at: last sign of life, mic }, without those who went silent. */
async function read(groupId, now = Date.now()) {
  const [[, raw], [, rev]] = await redis.multi().hgetall(keyOf(groupId)).get(revKey(groupId)).exec();
  const all = Object.entries(raw).map(([userId, v]) => [userId, JSON.parse(v)]);
  const there = all.filter(([, p]) => now - p.at < HERE_MS).sort(([a, p], [b, q]) => p.j - q.j || (a < b ? -1 : 1));
  const silent = all.filter(([, p]) => now - p.at >= HERE_MS).map(([userId]) => userId);
  return { there: new Map(there), silent, rev: Number(rev ?? 0) };
}

const change = (groupId) => redis.multi().incr(revKey(groupId)).expire(revKey(groupId), REV_SECONDS);
const write = (groupId, userId, p) => change(groupId).hset(keyOf(groupId), userId.toString(), JSON.stringify(p)).expire(keyOf(groupId), KEEP_SECONDS).set(inKey(userId), groupId.toString(), 'EX', KEEP_SECONDS).exec();
const forget = (groupId, userIds) => change(groupId).hdel(keyOf(groupId), ...userIds.map(String)).exec();

const view = ({ there, rev }) => ({ rev, people: [...there].map(([userId, p]) => ({ userId, key: p.k, joinedAt: new Date(p.j).toISOString(), mic: p.mic })) });

function announce(groupId, memberIds, room) {
  for (const id of memberIds) emitToUser(id, 'voice:state', { groupId: groupId.toString(), ...view(room) });
}

/** For the group's chat: who is in its voice room. */
export async function voiceRoom(user, groupId) {
  const g = await groupFor(user.user_id, groupId);
  const [s, e] = await Promise.all([getSettings(), entitlementsFor(user.user_id)]);
  if (!isOn(s) || g.status !== 'open') return { available: false, canStart: false, max: s['groups.voice_max'], rev: 0, people: [] };
  return { available: true, canStart: e.features.voiceRooms === true, max: s['groups.voice_max'], ...view(await read(groupId)) };
}

/** In, with the microphone as the app says. Opening an empty room can need a plan; joining others never does. */
export async function joinVoice(user, sessionId, groupId, { mic = false } = {}, now = Date.now()) {
  const me = user.user_id.toString();
  const g = await groupFor(user.user_id, groupId);
  const s = await getSettings();
  if (!isOn(s) || g.status !== 'open') throw forbidden('VOICE_OFF', 'Voice rooms aren’t available at the moment');
  await consume(`voice:join:${me}`, 60, 3600, 'VOICE_LIMIT', 'You’ve joined a lot of voice rooms. Try again in a while.');
  if ((await activeCall(user, sessionId))?.status === 'active') throw conflict('VOICE_ON_CALL', 'You’re on a call. End it to join the voice room.');
  const before = await read(groupId, now);
  before.there.delete(me);
  if (!before.there.size) await requireFeature(user.user_id, 'voiceRooms');
  if (before.there.size >= s['groups.voice_max']) throw full(s);

  const elsewhere = await redis.get(inKey(me));
  if (elsewhere && elsewhere !== groupId.toString()) await takeOut(BigInt(elsewhere), me);
  if (before.silent.length) await forget(groupId, before.silent);
  await write(groupId, me, { s: String(sessionId), k: crypto.randomBytes(9).toString('base64url'), j: now, at: now, mic });
  const after = await read(groupId, now);
  const { there } = after;
  // Two came at once and there was one place: the first has it.
  if ([...there.keys()].indexOf(me) >= s['groups.voice_max']) {
    await forget(groupId, [me]);
    await redis.del(inKey(me));
    throw full(s);
  }
  announce(groupId, joinedOf(g), after);
  if (there.size === 1) {
    await countToday('voice', now);
    await tellOthers(g, user.user_id);
  }
  return { ...view(after), me: there.get(me).k, max: s['groups.voice_max'], hereSeconds: HERE_SECONDS, ...iceConfig(me) };
}

/** Without names: it can be on a locked screen. */
async function tellOthers(g, meId) {
  if (!(await redis.set(`voice:told:${g.group_id}`, '1', 'EX', TELL_SECONDS, 'NX'))) return;
  const words = { category: 'match', title: 'A voice room is open', body: g.kind === 'circle' ? 'Someone in one of your circles is there to talk.' : 'Someone from your double date is there to talk.', deepLink: groupLink(g.group_id), replaceUnread: true };
  const others = g.members.filter((m) => m.status === 'joined' && !m.muted && m.user_id !== meId);
  await Promise.all(others.map((m) => notify(m.user_id, words).catch((err) => logger.warn({ err }, 'voice room notice failed'))));
}

/** The member's own place, held by this phone. */
async function place(userId, sessionId, groupId, now) {
  const room = await read(groupId, now);
  const mine = room.there.get(userId.toString());
  if (!mine || mine.s !== String(sessionId)) throw notIn();
  return { ...room, mine };
}

/** "Still here", and whether the microphone is on. */
export async function hereVoice(user, sessionId, groupId, { mic }, now = Date.now()) {
  const g = await groupFor(user.user_id, groupId);
  const { silent, mine } = await place(user.user_id, sessionId, groupId, now);
  if (silent.length) await forget(groupId, silent);
  await write(groupId, user.user_id, { ...mine, at: now, mic });
  const after = await read(groupId, now);
  if (silent.length || mine.mic !== mic) announce(groupId, joinedOf(g), after);
  return view(after);
}

/** An offer, an answer or candidates, to one other person in the room. `n` counts the sender's offers, so that an answer fits its offer. */
export async function signalVoice(user, sessionId, groupId, { to, key, n, ...signal }, now = Date.now()) {
  // Whoever left the group left its room, so the room says enough.
  const { there, mine } = await place(user.user_id, sessionId, groupId, now);
  const other = there.get(to.toString());
  // Gone, or back on a new visit: what was meant for the last one is no use to them.
  if (!other || other.k !== key || to === user.user_id) throw notFound('VOICE_GONE', 'They left the voice room');
  await consume(`voice:signal:${user.user_id}`, 600, 60, 'VOICE_LIMIT', 'Too many connection attempts. Try again in a minute.');
  const passed = passOn(signal);
  if (passed) emitToSession(other.s, 'voice:signal', { groupId: groupId.toString(), from: user.user_id.toString(), key: mine.k, n, ...passed });
  return { passed: Boolean(passed) };
}

/** Out of one room, whichever phone asks for it. The others are told. */
async function takeOut(groupId, userId) {
  await redis.del(inKey(userId));
  const gone = (await forget(groupId, [userId])).at(-1)[1];
  if (!gone) return false;
  // Not "the group as they see it": they may be out of it already.
  const g = await prisma.tbl_group.findUnique({ where: { group_id: groupId }, include: withMembers });
  if (g) announce(groupId, joinedOf(g), await read(groupId));
  return true;
}

export async function leaveVoice(user, sessionId, groupId) {
  const held = await redis.hget(keyOf(groupId), user.user_id.toString());
  // Another of their phones took over: that one stays.
  if (!held || JSON.parse(held).s !== String(sessionId)) return { left: false };
  return { left: await takeOut(groupId, user.user_id) };
}

/** Out of any room at once: left or taken out of the group, restricted, banned, or an account that closes. */
export async function leaveVoiceRooms(userId, groupId = null) {
  const at = await redis.get(inKey(userId));
  if (at && (!groupId || at === groupId.toString())) await takeOut(BigInt(at), userId);
}

/** The group ended, and its room with it. */
export async function endVoice(groupId) {
  const people = await redis.hkeys(keyOf(groupId));
  await redis.del(keyOf(groupId), ...people.map(inKey));
}
