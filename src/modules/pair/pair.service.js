import { prisma } from '../../common/prisma.js';
import { badRequest, notFound } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { entitlementsFor } from '../billing/billing.service.js';
import { participantView } from '../chat/chat.service.js';
import { filterFor } from '../chat/messageFilter.js';
import { ageFromDob } from '../profiles/profile.helpers.js';
import { photoUrl } from '../profiles/profile.serializer.js';
import { nextUp } from './calendar.service.js';
import { challengesOf } from './challenges.service.js';
import { waitingGames } from './games.service.js';
import { memoriesSummary } from './memories.service.js';
import { open, PARTS } from './pair.common.js';
import { songsSummary } from './songs.service.js';
import { watchingNow } from './watch.service.js';

/** The shared page: who it is with, what each part holds, and what this member can add to. A part that is off is null. */
export async function overview(user, conversationId) {
  const meId = user.user_id;
  const { conv, other } = await participantView(meId, conversationId);
  const [s, e, filter] = await Promise.all([getSettings(), entitlementsFor(meId), filterFor(meId)]);
  const part = async (feature, load) => (s[PARTS[feature].setting] === 1 ? { canAdd: PARTS[feature].free || e.features[feature] === true, ...(await load()) } : null);
  const [calendar, memories, games, challenges, playlist, watch] = await Promise.all([
    part('coupleCalendar', async () => ({ next: await nextUp(meId, conversationId, filter) })),
    part('sharedMemories', () => memoriesSummary(meId, conversationId)),
    part('pairGames', async () => ({
      waiting: await waitingGames(conv, meId),
      finished: await prisma.tbl_pair_game.count({ where: { conversation_id: conversationId, finished_at: { not: null } } }),
    })),
    part('pairChallenges', () => challengesOf(meId, other, conversationId)),
    part('sharedPlaylist', () => songsSummary(meId, conversationId, filter)),
    part('watchTogether', async () => ({ now: await watchingNow(meId, other, conversationId) })),
  ]);
  return {
    conversationId: conversationId.toString(),
    user: { userId: other.user_id.toString(), displayName: other.profile?.display_name ?? 'Member', age: other.profile ? ageFromDob(other.profile.date_of_birth) : null, photoUrl: other.media[0] ? photoUrl(other.media[0]) : null },
    matchedAt: conv.match.matched_at,
    calendar,
    memories,
    games,
    challenges,
    playlist,
    watch,
  };
}

/** What waits for this member in this match. Small, because the chat asks each time it opens. */
export async function waiting(user, conversationId) {
  const { conv, other } = await participantView(user.user_id, conversationId);
  const s = await getSettings();
  const on = (feature) => s[PARTS[feature].setting] === 1;
  const [games, watch] = await Promise.all([on('pairGames') ? waitingGames(conv, user.user_id) : [], on('watchTogether') ? watchingNow(user.user_id, other, conversationId) : null]);
  return { games, watch };
}

// ─────────────────────────────────────────────── Reports

/** `event:12`, `memory:3` or `song:7`: something the reported member wrote on a page the reporter shares, open or closed. */
export async function sharedEvidence(reporterId, reportedId, ref) {
  const [, kind, id] = /^(event|memory|song):(\d{1,19})$/.exec(ref ?? '') ?? [];
  if (!kind) throw badRequest('SAFE_INVALID_CONTENT', 'Choose what to report');
  const conversation = { match: { OR: [{ user_low_id: reporterId }, { user_high_id: reporterId }] } };
  const find = {
    event: () => prisma.tbl_shared_event.findFirst({ where: { event_id: BigInt(id), created_by: reportedId, conversation } }),
    memory: () => prisma.tbl_shared_memory.findFirst({ where: { memory_id: BigInt(id), added_by: reportedId, conversation } }),
    song: () => prisma.tbl_shared_song.findFirst({ where: { song_id: BigInt(id), added_by: reportedId, conversation } }),
  }[kind];
  const row = await find();
  if (!row) throw notFound();
  const { label, text } = written(kind, row);
  return [{ messageId: `${kind}-${id}`, from: 'reported', reported: true, sentAt: row.created_date.toISOString(), text: `[${label}] ${text ?? ''}`.trim() }];
}

function written(kind, row) {
  const id = row.conversation_id;
  if (kind === 'event') {
    const { title, place } = open(id, 'event', row.details_enc) ?? {};
    return { label: 'Shared calendar', text: [title, place].filter(Boolean).join(' · ') };
  }
  if (kind === 'memory') return { label: 'Memory caption', text: open(id, 'memory', row.caption_enc) };
  const { title, artist, url } = open(id, 'song', row.details_enc) ?? {};
  return { label: 'Shared playlist', text: [title, artist, url].filter(Boolean).join(' · ') };
}

// ─────────────────────────────────────────────── The member's own data

/** What this member added and answered, for their copy of their data. The other member's part is theirs. */
export async function pairForExport(userId) {
  const [events, memories, songs, games] = await Promise.all([
    prisma.tbl_shared_event.findMany({ where: { created_by: userId }, orderBy: { event_id: 'asc' } }),
    prisma.tbl_shared_memory.findMany({ where: { added_by: userId }, orderBy: { memory_id: 'asc' } }),
    prisma.tbl_shared_song.findMany({ where: { added_by: userId }, orderBy: { song_id: 'asc' } }),
    prisma.tbl_pair_game.findMany({ where: { conversation: { match: { OR: [{ user_low_id: userId }, { user_high_id: userId }] } } }, include: { conversation: { include: { match: true } } }, orderBy: { game_id: 'asc' } }),
  ]);
  const at = (r) => ({ conversationId: r.conversation_id.toString(), addedAt: r.created_date });
  return {
    calendar: events.map((r) => ({ ...open(r.conversation_id, 'event', r.details_enc), startsAt: r.starts_at, ...at(r) })),
    memories: memories.map((r) => ({ messageId: r.message_id.toString(), caption: open(r.conversation_id, 'memory', r.caption_enc), ...at(r) })),
    songs: songs.map((r) => ({ ...open(r.conversation_id, 'song', r.details_enc), ...at(r) })),
    gameAnswers: games
      .map((r) => ({ game: r.game_key, at: r.created_date, ...open(r.conversation_id, 'game', r.conversation.match.user_low_id === userId ? r.low_answers_enc : r.high_answers_enc) }))
      .filter((g) => g.answers),
  };
}

/** Account deletion, in its transaction: what they added, and the games and challenges both took part in. */
export async function forgetPair(tx, userId) {
  const theirs = { conversation: { match: { OR: [{ user_low_id: userId }, { user_high_id: userId }] } } };
  await tx.tbl_shared_event.deleteMany({ where: { created_by: userId } });
  await tx.tbl_shared_memory.deleteMany({ where: { added_by: userId } });
  await tx.tbl_shared_song.deleteMany({ where: { added_by: userId } });
  await tx.tbl_pair_game.deleteMany({ where: theirs });
  await tx.tbl_pair_challenge.deleteMany({ where: theirs });
}
