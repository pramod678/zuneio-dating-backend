import { logger } from '../../common/logger.js';
import { openText, sealText } from '../../common/crypto.js';
import { forbidden, notFound } from '../../common/errors.js';
import { redis } from '../../common/redis.js';
import { getSettings } from '../../common/settings.js';
import { emitToUser } from '../../realtime/socket.js';
import { requireFeature } from '../billing/billing.service.js';
import { analyzeMessage, recordSignals, warningFor } from '../chat/chat.safety.js';
import { participantView } from '../chat/chat.service.js';
import { messageContext } from '../chat/message.codec.js';
import { filterReason } from '../chat/messageFilter.js';
import { isBlockedEitherWay } from '../discovery/discovery.service.js';
import { notify } from '../notifications/notifications.service.js';

/**
 * For two: the page a match shares ("You & Asha"), with a calendar, memories, games, weekly challenges and a
 * playlist. Each part has its own switch (Settings) and its own line in the plans. Only adding or starting
 * something needs the plan: the other member can always look, answer and remove.
 * `free` parts are never in a plan: YouTube doesn't allow charging people to watch in its player.
 */
export const PARTS = {
  coupleCalendar: { setting: 'pair.calendar_enabled', name: 'The shared calendar' },
  sharedMemories: { setting: 'pair.memories_enabled', name: 'Shared memories' },
  pairGames: { setting: 'pair.games_enabled', name: 'Games for two' },
  pairChallenges: { setting: 'pair.challenges_enabled', name: 'Challenges for two' },
  sharedPlaylist: { setting: 'pair.playlist_enabled', name: 'The shared playlist' },
  watchTogether: { setting: 'pair.watch_enabled', name: 'Watching together', free: true },
};

export const deepLinkOf = (conversationId) => `zuneio://us/${conversationId}`;

/** Checks before something is added: the part is on, neither has blocked the other, and the member's plan has it if it needs one. */
export async function pairToAddTo(user, conversationId, feature) {
  const pair = await participantView(user.user_id, conversationId);
  const s = await getSettings();
  if (s[PARTS[feature].setting] !== 1) throw forbidden('PAIR_OFF', `${PARTS[feature].name} isn’t available at the moment`);
  if (await isBlockedEitherWay(user.user_id, pair.other.user_id)) throw notFound();
  if (!PARTS[feature].free) await requireFeature(user.user_id, feature);
  return { ...pair, settings: s };
}

/** Both members' open screens fetch this part again. */
export function changed(conversationId, userIds, part) {
  for (const id of userIds) emitToUser(id, 'us:updated', { conversationId: conversationId.toString(), part });
}

/**
 * Tells the other member, in words that say nothing about the match or what was added. Nothing when they muted
 * the chat, and at most once per `quietHours` for each kind of news.
 */
export async function tell(conv, userId, kind, { title, body }, quietHours = 0) {
  if (conv.muted_user_ids.includes(userId)) return false;
  if (quietHours) {
    const first = await redis.set(`pair:told:${kind}:${conv.conversation_id}:${userId}`, '1', 'EX', quietHours * 3600, 'NX');
    if (!first) return false;
  }
  await notify(userId, { category: 'match', title, body, deepLink: deepLinkOf(conv.conversation_id), replaceUnread: true });
  return true;
}

// ─────────────────────────────────────────────── What members write

const context = (conversationId, kind) => `${messageContext(conversationId)}:${kind}`;

/** Encrypted like messages, and only readable inside its own conversation and for its own kind. */
export const seal = (conversationId, kind, value) => sealText(JSON.stringify(value), context(conversationId, kind));

export function open(conversationId, kind, sealed) {
  if (!sealed) return null;
  try {
    return JSON.parse(openText(sealed, context(conversationId, kind)));
  } catch (err) {
    logger.error({ err, kind, conversationId: conversationId.toString() }, 'shared item could not be decrypted');
    return null;
  }
}

/** One line of text: no line breaks, control or direction-changing characters. Null when nothing is left. */
export function line(raw) {
  // eslint-disable-next-line no-control-regex
  const t = (raw ?? '').replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '').replace(/[\u0000-\u001F\u007F\s]+/g, ' ').trim();
  return t || null;
}

/** What the other member wrote gets the same warning and the same filter as a message from them. */
export function careOf(text, mine, filter) {
  if (mine || !text) return { warning: null, filtered: null };
  return { warning: warningFor(analyzeMessage(text)), filtered: filterReason(filter, text) };
}

/** Repeated payment or code requests count towards a safety check wherever they are written. */
export const noteSignals = (userId, conversationId, ref, text) =>
  recordSignals(userId, conversationId, ref, analyzeMessage(text)).catch((err) => logger.error({ err }, 'signal recording failed'));
