import { badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { logger } from '../../common/logger.js';
import { countToday } from '../../common/dayCount.js';
import { consume } from '../../common/rateLimit.js';
import { redis } from '../../common/redis.js';
import { getSettings } from '../../common/settings.js';
import { emitToUser } from '../../realtime/socket.js';
import { participantView } from '../chat/chat.service.js';
import { line, PARTS, pairToAddTo, tell } from './pair.common.js';

/**
 * Two matches watch a YouTube video at the same moment, each in YouTube's own player. The server only remembers
 * which video, whether it is playing and where it was at what time; each app works out the rest. Nothing is
 * downloaded, stored or passed on, and what was watched is forgotten soon after they leave.
 *
 * Realtime: watch:state → both members' devices { conversationId, state }, where `state` is null once it is over.
 */
/** Nobody touched it or was there for this long: forgotten. */
const KEEP_SECONDS = 3 * 3600;
/** Apps say they are there every 20 seconds. */
const HERE_MS = 50_000;
const LOOKUP_MS = 3000;
const TITLE_MAX = 120;
/** YouTube's longest is 12 hours. */
export const POSITION_MAX = 12 * 3600;

const keyOf = (conversationId) => `watch:${conversationId}`;

/** The video's id from any of YouTube's own links. */
export function videoIdOf(raw) {
  const refused = () => badRequest('WATCH_LINK_UNKNOWN', 'Use a video’s link from YouTube');
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`);
  } catch {
    throw refused();
  }
  if (u.port || u.username || u.password) throw refused();
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  const id = host === 'youtu.be' ? u.pathname.slice(1) : host !== 'youtube.com' ? null : u.pathname === '/watch' ? u.searchParams.get('v') : u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]+)\/?$/)?.[1];
  if (!/^[\w-]{11}$/.test(id ?? '')) throw refused();
  return id;
}

/**
 * The video's name, asked from YouTube without a key and without anything about the member. Null when YouTube
 * doesn't answer in time; refused when it says that the video isn't there or may only be watched on YouTube.
 */
export async function videoTitle(id, fetchImpl = fetch) {
  let res;
  try {
    res = await fetchImpl(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`, { signal: AbortSignal.timeout(LOOKUP_MS), redirect: 'error' });
  } catch (err) {
    logger.warn({ err: err.message }, 'video name lookup failed');
    return null;
  }
  if (res.status === 401 || res.status === 403) throw conflict('WATCH_NOT_ALLOWED', 'This video can only be watched on YouTube itself. Choose another one.');
  if (res.status === 400 || res.status === 404) throw notFound('WATCH_NOT_FOUND', 'YouTube doesn’t have this video. It may be private or deleted.');
  if (!res.ok) return null;
  const { title } = await res.json().catch(() => ({}));
  const clean = typeof title === 'string' ? line(title) : null;
  return clean && [...clean].length > TITLE_MAX ? `${[...clean].slice(0, TITLE_MAX - 1).join('').trim()}…` : clean;
}

const isHere = (raw, userId, now) => now - Number(raw[`here:${userId}`] ?? 0) < HERE_MS;

/** Paused where it was when the last of them left, so that nobody comes back to a video that ran on without them. */
const pausedAt = (raw, at, now) => ({ ...raw, playing: '0', position: String(Math.min(POSITION_MAX, Number(raw.position) + Math.max(0, at - Number(raw.at)) / 1000)), at: String(now) });

/** The same when an app was closed without saying so: the last sign of either of them counts. */
function settled(raw, now) {
  if (raw.playing !== '1') return raw;
  const last = Math.max(...Object.entries(raw).filter(([k]) => k.startsWith('here:')).map(([, v]) => Number(v)), Number(raw.at));
  return now - last < HERE_MS ? raw : pausedAt(raw, last, now);
}

/** As one of the two sees it. `now` is this server's clock, so that an app with a wrong one can work out the moment. */
function stateView(stored, meId, otherId, now = Date.now()) {
  if (!stored?.videoId) return null;
  const raw = settled(stored, now);
  return {
    videoId: raw.videoId,
    title: raw.title || null,
    mine: raw.by === meId.toString(),
    playing: raw.playing === '1',
    position: Number(raw.position),
    at: Number(raw.at),
    now,
    rev: Number(raw.rev),
    theyAreHere: isHere(raw, otherId, now),
  };
}

const read = (conversationId) => redis.hgetall(keyOf(conversationId));

/** Writes and reads back in one go, so that two changes at the same moment end the same way for both. */
async function write(conversationId, fields) {
  const key = keyOf(conversationId);
  const results = await redis.multi().hset(key, fields).hincrby(key, 'rev', 1).expire(key, KEEP_SECONDS).hgetall(key).exec();
  for (const [err] of results) if (err) throw err;
  return results.at(-1)[1];
}

function announce(conversationId, raw, me, other) {
  const id = conversationId.toString();
  emitToUser(me.user_id, 'watch:state', { conversationId: id, state: stateView(raw, me.user_id, other.user_id) });
  emitToUser(other.user_id, 'watch:state', { conversationId: id, state: stateView(raw, other.user_id, me.user_id) });
}

const isOn = (s) => s[PARTS.watchTogether.setting] === 1;

/** What is on, for the page itself. */
export async function watching(user, conversationId) {
  const meId = user.user_id;
  const { other } = await participantView(meId, conversationId);
  if (!isOn(await getSettings())) return { available: false, state: null };
  return { available: true, state: stateView(await read(conversationId), meId, other.user_id) };
}

/** For the shared page and the chat: the name of what is on, or null. */
export async function watchingNow(meId, other, conversationId) {
  const state = stateView(await read(conversationId), meId, other.user_id);
  return state && { title: state.title, theyAreHere: state.theyAreHere };
}

/**
 * Puts a video on, in place of the one before. It starts paused, so that both can get there. The numbers start
 * from the time, so that they also go up from one evening to the next.
 */
export async function startWatching(user, conversationId, { link }, fetchImpl) {
  const meId = user.user_id;
  const { conv, me, other } = await pairToAddTo(user, conversationId, 'watchTogether');
  const videoId = videoIdOf(link);
  await consume(`pair:watch:${meId}`, 60, 3600, 'PAIR_LIMIT', 'You’ve chosen a lot of videos. Try again in a while.');
  const title = await videoTitle(videoId, fetchImpl);
  const now = Date.now();
  const fresh = !(await redis.exists(keyOf(conversationId)));
  const raw = await write(conversationId, { videoId, title: title ?? '', by: meId.toString(), playing: '0', position: '0', at: String(now), rev: String(now), [`here:${meId}`]: String(now) });
  announce(conversationId, raw, me, other);
  await countToday('watch', now);
  if (fresh && !isHere(raw, other.user_id, now)) {
    await tell(conv, other.user_id, 'watch', { title: 'Watch something together', body: 'A match has put on a video for the two of you.' }, 1);
  }
  return stateView(raw, meId, other.user_id, now);
}

/** Play, pause or move, for both. Either of them can. */
export async function controlWatching(user, conversationId, { playing, position, videoId }) {
  const meId = user.user_id;
  const { me, other } = await participantView(meId, conversationId);
  if (!isOn(await getSettings())) throw forbidden('PAIR_OFF', 'Watching together isn’t available at the moment');
  await consume(`pair:watch:control:${meId}`, 120, 60, 'PAIR_LIMIT', 'That’s a lot of changes. Try again in a moment.');
  const before = await read(conversationId);
  if (!before.videoId) throw notFound('WATCH_OVER', 'Nothing is on any more');
  // Meant for the video before this one: the other has just put on something else.
  if (before.videoId !== videoId) return stateView(before, meId, other.user_id);
  const now = Date.now();
  const raw = await write(conversationId, { playing: playing ? '1' : '0', position: String(position), at: String(now), [`here:${meId}`]: String(now) });
  announce(conversationId, raw, me, other);
  return stateView(raw, meId, other.user_id, now);
}

/** "I'm here", every now and then while the page is open, and "I've left" when it closes. The other is told when that changes. */
export async function hereWatching(user, conversationId, here) {
  const meId = user.user_id;
  const { me, other } = await participantView(meId, conversationId);
  const key = keyOf(conversationId);
  const before = await read(conversationId);
  if (!before.videoId) return { state: null };
  const now = Date.now();
  const was = isHere(before, meId, now);
  const mine = { [`here:${meId}`]: here ? String(now) : '0' };
  let after = settled(before, now);
  if (!here && after.playing === '1' && !isHere(after, other.user_id, now)) after = pausedAt(after, now, now);
  // Only a pause is written with it: play and move are the other requests' to change.
  const pause = after === before ? {} : { playing: after.playing, position: after.position, at: after.at };
  after = { ...after, ...mine };
  await redis.multi().hset(key, { ...mine, ...pause }).expire(key, KEEP_SECONDS).exec();
  // It ended in between: don't bring an empty one back.
  if (!(await redis.hexists(key, 'videoId'))) {
    await redis.del(key);
    return { state: null };
  }
  if (was !== here) announce(conversationId, after, me, other);
  return { state: stateView(after, meId, other.user_id, now) };
}

/** Either can take it off. */
export async function stopWatching(user, conversationId) {
  const { me, other } = await participantView(user.user_id, conversationId);
  if (await redis.del(keyOf(conversationId))) announce(conversationId, null, me, other);
  return { state: null };
}

/** The match ended. */
export const forgetWatching = (conversationId) => redis.del(keyOf(conversationId));
