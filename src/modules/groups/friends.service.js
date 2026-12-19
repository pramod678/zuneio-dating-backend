import { prisma, canonicalPair } from '../../common/prisma.js';
import { sha256 } from '../../common/crypto.js';
import { badRequest, conflict, notFound } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { isBlockedEitherWay } from '../discovery/discovery.service.js';
import { newCode, normalizeCode, spacedCode } from '../growth/growth.service.js';
import { notify } from '../notifications/notifications.service.js';
import { lockMember, peopleFor, requireKindOn } from './groups.common.js';

/**
 * Friends on Zuneio: two members who know each other already. One gives the other a code (in person, or in
 * another app), so there is no searching for people and no friend requests from strangers. The code works once,
 * for a day. Only a double date uses it.
 */
const CODE_HOURS = 24;

const other = (f, userId) => (f.user_low_id === userId ? f.user_high_id : f.user_low_id);
const ofMember = (userId) => ({ OR: [{ user_low_id: userId }, { user_high_id: userId }] });

export async function friendIds(userId, db = prisma) {
  return (await db.tbl_friend.findMany({ where: ofMember(userId), orderBy: { friend_id: 'asc' } })).map((f) => other(f, userId));
}

export async function myFriends(userId) {
  const ids = await friendIds(userId);
  const people = await peopleFor(userId, ids);
  return { items: ids.map(people) };
}

/** A new code; the one before stops working. Only its hash is kept. */
export async function makeFriendCode(userId, now = new Date()) {
  const s = await requireKindOn('double_date');
  await consume(`friends:code:${userId}`, 20, 86_400, 'FRIEND_LIMIT', 'You’ve made a lot of codes today. Try again tomorrow.');
  await requireRoom(userId, s);
  const code = newCode();
  const data = { code_hash: sha256(code), expires_at: new Date(now.getTime() + CODE_HOURS * 3_600_000) };
  await prisma.tbl_friend_code.upsert({ where: { user_id: userId }, create: { user_id: userId, ...data }, update: data });
  return { code: spacedCode(code), expiresAt: data.expires_at };
}

async function requireRoom(userId, s, db = prisma) {
  if ((await db.tbl_friend.count({ where: ofMember(userId) })) >= s['groups.friends_max']) throw conflict('FRIEND_FULL', `You can have up to ${s['groups.friends_max']} friends here. Remove one first.`);
}

/** Uses a code someone gave this member. Wrong, used and old codes all look the same. */
export async function addFriend(user, rawCode, now = new Date()) {
  const me = user.user_id;
  const s = await requireKindOn('double_date');
  await consume(`friends:try:${me}`, 10, 3600, 'FRIEND_TRIES', 'Too many tries. Wait an hour, or ask your friend for a new code.');
  const wrong = () => badRequest('FRIEND_CODE', 'This code doesn’t work. Ask your friend for a new one.');
  const row = await prisma.tbl_friend_code.findFirst({ where: { code_hash: sha256(normalizeCode(rawCode)), expires_at: { gt: now }, user: { is_deleted: false, banned_at: null } } });
  if (!row) throw wrong();
  if (row.user_id === me) throw badRequest('FRIEND_SELF', 'This is your own code. Give it to a friend.');
  if (await isBlockedEitherWay(me, row.user_id)) throw wrong();
  const [low, high] = canonicalPair(me, row.user_id);
  await prisma.$transaction(async (tx) => {
    await lockMember(tx, low);
    await lockMember(tx, high);
    if (await tx.tbl_friend.findUnique({ where: { user_low_id_user_high_id: { user_low_id: low, user_high_id: high } } })) throw conflict('FRIEND_ALREADY', 'You’re friends here already');
    await requireRoom(me, s, tx);
    if ((await tx.tbl_friend.count({ where: ofMember(row.user_id) })) >= s['groups.friends_max']) throw wrong();
    // Used up, unless someone else was faster.
    if (!(await tx.tbl_friend_code.deleteMany({ where: { user_id: row.user_id, code_hash: row.code_hash } })).count) throw wrong();
    await tx.tbl_friend.create({ data: { user_low_id: low, user_high_id: high } });
  });
  await notify(row.user_id, { category: 'match', title: 'You have a new friend on Zuneio', body: 'Someone used your friend code. You can plan a double date together.', deepLink: 'zuneio://friends' });
  return { friend: (await peopleFor(me, [row.user_id]))(row.user_id) };
}

export async function removeFriend(userId, friendId) {
  const [low, high] = canonicalPair(userId, friendId);
  if (!(await prisma.tbl_friend.deleteMany({ where: { user_low_id: low, user_high_id: high } })).count) throw notFound();
}
