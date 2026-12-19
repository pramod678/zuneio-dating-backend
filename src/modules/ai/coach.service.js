import { prisma } from '../../common/prisma.js';
import { getSettings } from '../../common/settings.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { coach } from './coach.js';

const DAY_MS = 86_400_000;
const WAITING_AFTER_MS = 12 * 3_600_000;
const STRONG_CHAT = 20; // messages in the last two weeks, with both members writing

/** Counts about the member's own open chats in one query; no message is read or decrypted. */
async function chatFacts(me, now) {
  const [row] = await prisma.$queryRaw`
    WITH chats AS (
      SELECT c.conversation_id, m.matched_at
      FROM tbl_match_master m
      JOIN tbl_conversation c ON c.match_id = m.match_id AND c.is_open
      JOIN tbl_user_master o ON o.user_id = CASE WHEN m.user_low_id = ${me} THEN m.user_high_id ELSE m.user_low_id END
      WHERE m.status = 'active' AND (m.user_low_id = ${me} OR m.user_high_id = ${me}) AND o.is_deleted IS NOT TRUE AND o.banned_at IS NULL
    ), stats AS (
      SELECT ch.conversation_id,
        (SELECT x.sender_user_id FROM tbl_message x WHERE x.conversation_id = ch.conversation_id AND NOT x.is_deleted AND x.unsent_at IS NULL AND x.call_id IS NULL ORDER BY x.message_id DESC LIMIT 1) AS last_sender,
        (SELECT x.created_date FROM tbl_message x WHERE x.conversation_id = ch.conversation_id AND NOT x.is_deleted AND x.unsent_at IS NULL AND x.call_id IS NULL ORDER BY x.message_id DESC LIMIT 1) AS last_at,
        (SELECT count(*) FROM tbl_message x WHERE x.conversation_id = ch.conversation_id AND x.sender_user_id = ${me} AND NOT x.is_deleted AND x.created_date > ${new Date(now.getTime() - 14 * DAY_MS)}) AS mine,
        (SELECT count(*) FROM tbl_message x WHERE x.conversation_id = ch.conversation_id AND x.sender_user_id <> ${me} AND NOT x.is_deleted AND x.created_date > ${new Date(now.getTime() - 14 * DAY_MS)}) AS theirs,
        EXISTS (SELECT 1 FROM tbl_date_plan p JOIN tbl_message x ON x.message_id = p.message_id WHERE x.conversation_id = ch.conversation_id AND p.status IN ('proposed', 'accepted')) AS planned
      FROM chats ch
    )
    SELECT count(*)::int AS open_chats,
      count(*) FILTER (WHERE last_sender IS NULL)::int AS new_matches,
      count(*) FILTER (WHERE last_sender <> ${me} AND last_at < ${new Date(now.getTime() - WAITING_AFTER_MS)} AND last_at > ${new Date(now.getTime() - 30 * DAY_MS)})::int AS waiting,
      count(*) FILTER (WHERE mine + theirs >= ${STRONG_CHAT} AND mine > 4 AND theirs > 4 AND NOT planned)::int AS ready
    FROM stats`;
  return { openChats: row.open_chats, newMatches: row.new_matches, waiting: row.waiting, readyForDate: row.ready };
}

/** The member's own numbers behind the advice. */
export async function coachFacts(me, now = new Date()) {
  const since = new Date(now.getTime() - 30 * DAY_MS);
  const [s, user, likes30, likesWithNote30, quiz, chats] = await Promise.all([
    getSettings(),
    prisma.tbl_user_master.findUnique({
      where: { user_id: me },
      include: { profile: true, _count: { select: { interests: true, prompt_answers: true, media: { where: { is_deleted: false, moderation_status: 'approved' } } } } },
    }),
    prisma.tbl_user_like.count({ where: { actor_user_id: me, created_date: { gte: since } } }),
    prisma.tbl_user_like.count({ where: { actor_user_id: me, created_date: { gte: since }, note_enc: { not: null } } }),
    ifMigrated(() => prisma.tbl_user_personality.count({ where: { user_id: me } }), 0),
    chatFacts(me, now),
  ]);
  return {
    photos: user._count.media,
    bioLength: [...(user.profile.bio ?? '')].length,
    prompts: user._count.prompt_answers,
    interests: user._count.interests,
    verified: Boolean(user.photo_verified_at),
    verificationOffered: s['verification.face_check_enabled'] === 1,
    quizDone: quiz > 0,
    quizOffered: s['compatibility.enabled'] === 1,
    likes30,
    likesWithNote30,
    ...chats,
  };
}

export const coachFor = async (me, now) => coach(await coachFacts(me, now));
