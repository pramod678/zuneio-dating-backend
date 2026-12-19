import { prisma } from '../../common/prisma.js';
import { sha256 } from '../../common/crypto.js';
import { conflict } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { entitlementsFor } from '../billing/billing.service.js';
import { callsAvailable } from '../calls/calls.service.js';
import { participantView } from '../chat/chat.service.js';
import { changed, pairToAddTo, tell } from './pair.common.js';

/**
 * Three small things to do together in a week. Progress is worked out from what both members really did, never
 * from a "done" button, and nothing is earned: a challenge can't be a reason to send empty messages.
 */
const DAY = 86_400_000;
const INDIA = 330 * 60_000;
const PER_WEEK = 3;
const CALL_SECONDS = 600;

/** The Monday (India time) `now` is in: as stored, and the moments the week starts and ends. */
export function weekOf(now = new Date()) {
  const local = new Date(now.getTime() + INDIA);
  const day = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - ((local.getUTCDay() + 6) % 7) * DAY;
  return { start: new Date(day), from: new Date(day - INDIA), to: new Date(day + 7 * DAY - INDIA) };
}

/** Dates are stored without a time zone, in UTC: passed as text so the database session's own zone can't shift them. */
const utc = (d) => d.toISOString().slice(0, -1);
const within = ({ from, to }) => ({ gte: from, lt: to });
const each = (ids) => ({ meId, otherId }) => ({ kind: 'each', mine: ids.has(meId), theirs: ids.has(otherId), done: ids.has(meId) && ids.has(otherId) });
const upTo = (count, target) => () => ({ kind: 'count', count: Math.min(count, target), target, done: count >= target });

/** Who sent at least one message of this kind in the week. */
const senders = async (id, week, kind) => new Set((await prisma.tbl_message.groupBy({ by: ['sender_user_id'], where: { conversation_id: id, kind, created_date: within(week), unsent_at: null, is_deleted: false, call_id: null } })).map((r) => r.sender_user_id));

/** `can(x)`: whether both members are able to do it, so nobody is set something they can't finish. */
const CHALLENGES = {
  talk_days: {
    title: 'Talk on three days',
    about: 'You both send a message on three different days.',
    can: () => true,
    async progress(id, week) {
      const [{ n }] = await prisma.$queryRaw`
        SELECT count(*)::int AS n FROM (
          SELECT 1 FROM tbl_message
          WHERE conversation_id = ${id} AND created_date >= ${utc(week.from)}::timestamp AND created_date < ${utc(week.to)}::timestamp AND call_id IS NULL AND unsent_at IS NULL AND is_deleted = false
          GROUP BY (created_date + interval '330 minutes')::date HAVING count(DISTINCT sender_user_id) = 2
        ) days`;
      return upTo(n, 3);
    },
  },
  voice_each: {
    title: 'Hear each other',
    about: 'Each of you sends a voice message.',
    can: (x) => x.both('voiceMessages'),
    progress: async (id, week) => each(await senders(id, week, 'voice')),
  },
  photo_each: {
    title: 'Show your day',
    about: 'Each of you sends a photo of something from your day.',
    can: (x) => x.both('chatPhotos'),
    progress: async (id, week) => each(await senders(id, week, 'photo')),
  },
  game: {
    title: 'Play a game',
    about: 'Finish a game together.',
    can: (x) => x.on('pair.games_enabled') && x.either('pairGames'),
    progress: async (id, week) => upTo(await prisma.tbl_pair_game.count({ where: { conversation_id: id, finished_at: within(week) } }), 1),
  },
  date: {
    title: 'Plan a date',
    about: 'Agree on a date in the chat. A video date counts too.',
    can: () => true,
    progress: async (id, week) => upTo(await prisma.tbl_date_plan.count({ where: { status: 'accepted', responded_at: within(week), message: { conversation_id: id, unsent_at: null } } }), 1),
  },
  song_each: {
    title: 'Swap songs',
    about: 'Each of you adds a song to your playlist.',
    can: (x) => x.on('pair.playlist_enabled') && x.both('sharedPlaylist'),
    progress: async (id, week) => each(new Set((await prisma.tbl_shared_song.groupBy({ by: ['added_by'], where: { conversation_id: id, created_date: within(week) } })).map((r) => r.added_by))),
  },
  memory: {
    title: 'Keep a memory',
    about: 'Save something from your chat that you both like.',
    can: (x) => x.on('pair.memories_enabled') && x.either('sharedMemories'),
    progress: async (id, week) => upTo(await prisma.tbl_shared_memory.count({ where: { conversation_id: id, created_date: within(week) } }), 1),
  },
  call: {
    title: 'Ten minutes on a call',
    about: 'Talk for ten minutes this week, voice or video.',
    can: (x) => callsAvailable(x.settings) && x.either('voiceCalls'),
    async progress(id, week) {
      const calls = await prisma.tbl_call.findMany({ where: { conversation_id: id, answered_at: within(week), ended_at: { not: null } }, select: { answered_at: true, ended_at: true } });
      const seconds = calls.reduce((sum, c) => sum + (c.ended_at - c.answered_at) / 1000, 0);
      return upTo(Math.floor(Math.min(seconds, CALL_SECONDS) / 60), CALL_SECONDS / 60);
    },
  },
};

/** Works out each row's progress in its own week, and records the moment one is first seen finished. */
async function settle(rows, conversationId, who) {
  return Promise.all(
    rows.map(async (row) => {
      const c = CHALLENGES[row.challenge_key];
      if (!c) return null;
      const base = { key: row.challenge_key, title: c.title, about: c.about };
      const { done, ...progress } = (await c.progress(conversationId, weekOf(new Date(row.week_start.getTime() + DAY))))(who);
      if (done && !row.completed_at) {
        await prisma.tbl_pair_challenge.updateMany({ where: { conversation_id: conversationId, week_start: row.week_start, challenge_key: row.challenge_key, completed_at: null }, data: { completed_at: new Date() } });
      }
      // Once finished it stays finished, whatever is deleted later.
      return { ...base, ...progress, done: done || row.completed_at !== null };
    }),
  );
}

export async function challengesOf(meId, other, conversationId, now = new Date()) {
  const week = weekOf(now);
  const lastWeek = new Date(week.start.getTime() - 7 * DAY);
  const who = { meId, otherId: other.user_id };
  const rows = await prisma.tbl_pair_challenge.findMany({ where: { conversation_id: conversationId, week_start: { gte: lastWeek } }, orderBy: [{ week_start: 'asc' }, { challenge_key: 'asc' }] });
  const current = rows.filter((r) => r.week_start.getTime() === week.start.getTime());
  // Finished on Sunday night but never looked at: still counts.
  await settle(rows.filter((r) => r.week_start < week.start && !r.completed_at), conversationId, who);
  const items = (await settle(current, conversationId, who)).filter(Boolean);
  return {
    started: current.length > 0,
    endsAt: week.to,
    items,
    // Over all weeks, this one included.
    completed: await prisma.tbl_pair_challenge.count({ where: { conversation_id: conversationId, completed_at: { not: null } } }),
  };
}

export async function challenges(user, conversationId, now) {
  const { other } = await participantView(user.user_id, conversationId);
  return challengesOf(user.user_id, other, conversationId, now);
}

/** Starts this week's three for both members. The same for both, different next week. */
export async function startChallenges(user, conversationId, now = new Date()) {
  const meId = user.user_id;
  const { conv, other } = await pairToAddTo(user, conversationId, 'pairChallenges');
  const week = weekOf(now);
  const [settings, mine, theirs] = await Promise.all([getSettings(), entitlementsFor(meId), entitlementsFor(other.user_id)]);
  const x = {
    settings,
    on: (key) => settings[key] === 1,
    both: (f) => mine.features[f] && theirs.features[f],
    either: (f) => mine.features[f] || theirs.features[f],
  };
  const started = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_036}::int, ${Number(conversationId % 2147483647n)}::int)`;
    const here = { conversation_id: conversationId };
    if (await tx.tbl_pair_challenge.count({ where: { ...here, week_start: week.start } })) return false;
    const last = new Set((await tx.tbl_pair_challenge.findMany({ where: { ...here, week_start: new Date(week.start.getTime() - 7 * DAY) } })).map((r) => r.challenge_key));
    const order = (key) => `${last.has(key) ? 1 : 0}${sha256(`${conversationId}|${week.start.toISOString()}|${key}`)}`;
    const keys = Object.keys(CHALLENGES).filter((k) => CHALLENGES[k].can(x)).sort((a, b) => (order(a) < order(b) ? -1 : 1)).slice(0, PER_WEEK);
    if (!keys.length) throw conflict('CHALLENGES_NONE', 'There’s nothing to set at the moment. Try again later.');
    await tx.tbl_pair_challenge.createMany({ data: keys.map((challenge_key) => ({ ...here, week_start: week.start, challenge_key })) });
    return true;
  });
  if (started) {
    changed(conversationId, [meId, other.user_id], 'challenges');
    await tell(conv, other.user_id, 'challenges', { title: 'This week, together', body: 'A match started three small challenges for you both.' }, 24);
  }
  return challengesOf(meId, other, conversationId, now);
}
