import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { emitToUser } from '../../realtime/socket.js';
import { analyzeMessage } from '../chat/chat.safety.js';
import { applyFilter, filterFor, isOffensive } from '../chat/messageFilter.js';
import { notify } from '../notifications/notifications.service.js';
import { line } from '../pair/pair.common.js';
import { blockedWithAny, changed, gone, groupFor, joinedOf, lockGroup, lockMember, matchedWith, open, peopleFor, PRESENT, requireKindOn, requireToStart, seal, withMembers } from './groups.common.js';
import { friendIds } from './friends.service.js';
import { groupLink, messageText, messageView, note } from './groupMessages.service.js';
import { plansOf, planView } from './groupPlans.service.js';
import { endVoice, leaveVoiceRooms } from './voice.service.js';

export const NAME_MAX = 40;
/** How many matches a circle starts with, at least. Two people have their own chat. */
export const CIRCLE_MIN = 2;
/** A double date not everyone agreed to by then is over, and what was written in a group that ended is deleted. */
const FORMING_DAYS = 7;
const KEEP_DAYS = 30;
const DAY = 86_400_000;

const LIST = 'zuneio://groups';
const of = (g, userId) => g.members.find((m) => m.user_id === userId);
const waitingIn = (g) => g.members.filter((m) => m.status === 'invited');
const nameOf = (g) => (g.name_enc ? open(g.group_id, 'name', g.name_enc) : null);
/** A double date is always four people, also while the friend still has to choose who to bring. */
const waitingCount = (g) => (g.kind === 'double_date' ? 4 - joinedOf(g).length : waitingIn(g).length);
/** What saying yes means: `friend` brings a match of their own. */
const roleOf = (g, m) => (g.kind === 'circle' ? 'circle' : m.side === 2 && m.invited_by === g.owner_user_id ? 'friend' : 'match');

// ─────────────────────────────────────────────── Reading

export async function myGroups(userId) {
  const rows = await prisma.tbl_group.findMany({
    where: { status: { not: 'ended' }, members: { some: { user_id: userId, status: { in: PRESENT } } } },
    include: withMembers,
    orderBy: { last_message_at: 'desc' },
    take: 100,
  });
  const inside = rows.filter((g) => of(g, userId).status === 'joined');
  const invites = rows.filter((g) => of(g, userId).status === 'invited');
  const ids = inside.map((g) => g.group_id);
  const [unread, last, plans, filter] = await Promise.all([unreadOf(userId), lastOf(userId, ids), plansOf(ids), filterFor(userId)]);
  const others = (g) => joinedOf(g).filter((id) => id !== userId);
  const people = await peopleFor(userId, [...inside.flatMap(others), ...invites.map((g) => of(g, userId).invited_by), ...[...last.values()].map((m) => m.sender_user_id)]);
  return {
    groups: inside.map((g) => {
      const m = last.get(g.group_id);
      return {
        id: g.group_id,
        kind: g.kind,
        status: g.status,
        name: nameOf(g),
        people: others(g).slice(0, 4).map(people),
        joined: joinedOf(g).length,
        waiting: waitingFor(userId, g),
        muted: of(g, userId).muted,
        unread: unread.get(g.group_id) ?? 0,
        last: m ? applyFilter(messageView(m, userId, people), filter) : null,
        plan: plans.get(g.group_id) ?? null,
        at: g.last_message_at,
      };
    }),
    invites: invites.map((g) => {
      const mine = of(g, userId);
      return { id: g.group_id, kind: g.kind, role: roleOf(g, mine), name: nameOf(g), from: people(mine.invited_by), joined: joinedOf(g).length, at: mine.created_date };
    }),
  };
}

/** Who started a circle sees how many haven't answered; in a double date everyone does, since it waits for all four. */
const waitingFor = (userId, g) => (g.kind === 'double_date' || g.owner_user_id === userId ? waitingCount(g) : 0);

async function unreadOf(userId) {
  const rows = await prisma.$queryRaw`
    SELECT m.group_id, count(*)::int AS n FROM tbl_group_member gm
    JOIN tbl_group_message m ON m.group_id = gm.group_id AND m.group_message_id > gm.last_read_id AND m.created_date >= gm.joined_at
    WHERE gm.user_id = ${userId} AND gm.status = 'joined' AND m.sender_user_id <> ${userId} AND m.unsent_at IS NULL AND m.kind IN ('text', 'plan')
    GROUP BY m.group_id`;
  return new Map(rows.map((r) => [r.group_id, r.n]));
}

async function lastOf(userId, ids) {
  if (!ids.length) return new Map();
  const latest = await prisma.$queryRaw`
    SELECT max(m.group_message_id) AS id FROM tbl_group_member gm
    JOIN tbl_group_message m ON m.group_id = gm.group_id AND m.created_date >= gm.joined_at
    WHERE gm.user_id = ${userId} AND gm.status = 'joined' GROUP BY m.group_id`;
  const rows = await prisma.tbl_group_message.findMany({ where: { group_message_id: { in: latest.map((r) => r.id) } } });
  return new Map(rows.map((m) => [m.group_id, m]));
}

export async function groupDetail(userId, groupId) {
  const g = await groupFor(userId, groupId);
  const s = await getSettings();
  const owner = g.owner_user_id === userId;
  // Someone who hasn't answered is shown only to the member who asked them.
  const shown = g.members.filter((m) => m.status === 'joined' || (m.status === 'invited' && m.invited_by === userId));
  const people = await peopleFor(userId, shown.map((m) => m.user_id));
  return {
    id: g.group_id,
    kind: g.kind,
    status: g.status,
    name: nameOf(g),
    owner,
    muted: of(g, userId).muted,
    members: shown.map((m) => ({ ...people(m.user_id), me: m.user_id === userId, owner: m.user_id === g.owner_user_id, side: m.side, joined: m.status === 'joined' })),
    waiting: waitingFor(userId, g),
    room: g.kind === 'circle' && owner ? Math.max(0, s['groups.circle_max'] - g.members.filter((m) => PRESENT.includes(m.status)).length) : 0,
    // Nobody is asked twice, so the app leaves them out of the choice.
    asked: owner && g.kind === 'circle' ? g.members.map((m) => m.user_id.toString()) : [],
    plan: await planView(userId, g),
  };
}

// ─────────────────────────────────────────────── Starting



async function requireOneMore(tx, userId, s) {
  await lockMember(tx, userId);
  if ((await tx.tbl_group.count({ where: { owner_user_id: userId, status: { not: 'ended' } } })) >= s['groups.open_max']) {
    throw conflict('GROUP_LIMIT', `You can have up to ${s['groups.open_max']} going at once. End one to start another.`);
  }
}

const invite = (userId, what) => notify(userId, { category: 'match', title: 'You have an invitation', body: what === 'circle' ? 'One of your matches asks you to join a circle.' : 'You’re asked to join a double date.', deepLink: LIST });

function cleanName(raw) {
  const name = line(raw);
  if (!name) throw badRequest('GROUP_NAME', 'Give the circle a name');
  if ([...name].length > NAME_MAX) throw badRequest('GROUP_NAME', `Keep the name to ${NAME_MAX} characters`);
  if (isOffensive(name) || analyzeMessage(name).length) throw badRequest('GROUP_NAME', 'Choose a name without rude words, links, numbers or anything about money');
  return name;
}

async function requireMatches(userId, ids) {
  if ((await matchedWith(userId, ids)).size !== ids.length) throw badRequest('GROUP_NOT_MATCH', 'You can only ask people you’re matched with');
}

export async function startCircle(user, { name: raw, userIds }, now = new Date()) {
  const me = user.user_id;
  const s = await requireToStart(me, 'circle');
  const name = cleanName(raw);
  const ids = [...new Set(userIds)];
  if (ids.length < CIRCLE_MIN) throw badRequest('GROUP_TOO_FEW', `Choose at least ${CIRCLE_MIN} matches`);
  if (ids.length > s['groups.circle_max'] - 1) throw badRequest('GROUP_TOO_MANY', `A circle has room for ${s['groups.circle_max']} people, you included`);
  await requireMatches(me, ids);
  await consume(`groups:start:${me}`, 10, DAY / 1000, 'GROUP_START_LIMIT', 'You’ve started a lot of groups today. Try again tomorrow.');
  const g = await prisma.$transaction(async (tx) => {
    await requireOneMore(tx, me, s);
    const g = await tx.tbl_group.create({ data: { kind: 'circle', status: 'open', owner_user_id: me } });
    await tx.tbl_group.update({ where: { group_id: g.group_id }, data: { name_enc: seal(g.group_id, 'name', name) } });
    await tx.tbl_group_member.createMany({ data: [{ group_id: g.group_id, user_id: me, status: 'joined', invited_by: me, joined_at: now }, ...ids.map((id) => ({ group_id: g.group_id, user_id: id, invited_by: me }))] });
    return g;
  });
  await invited(g.group_id, ids, 'circle');
  return { id: g.group_id };
}

export async function startDoubleDate(user, { friendId, matchUserId }, now = new Date()) {
  const me = user.user_id;
  const s = await requireToStart(me, 'double_date');
  if (!(await friendIds(me)).includes(friendId)) throw badRequest('GROUP_NOT_FRIEND', 'Choose one of your friends on Zuneio');
  if (friendId === matchUserId) throw badRequest('GROUP_SAME', 'Choose a friend, and someone else as your match');
  await requireMatches(me, [matchUserId]);
  await consume(`groups:start:${me}`, 10, DAY / 1000, 'GROUP_START_LIMIT', 'You’ve started a lot of groups today. Try again tomorrow.');
  const g = await prisma.$transaction(async (tx) => {
    await requireOneMore(tx, me, s);
    return tx.tbl_group.create({
      data: {
        kind: 'double_date',
        status: 'forming',
        owner_user_id: me,
        members: {
          create: [
            { user_id: me, status: 'joined', invited_by: me, side: 1, joined_at: now },
            { user_id: matchUserId, invited_by: me, side: 1 },
            { user_id: friendId, invited_by: me, side: 2 },
          ],
        },
      },
    });
  });
  await invited(g.group_id, [friendId, matchUserId], 'double_date');
  return { id: g.group_id };
}

async function invited(groupId, ids, kind) {
  changed(groupId, ids);
  for (const id of ids) await invite(id, kind);
}

/** The owner asks more of their matches. Someone who said no, left or was removed isn't asked again. */
export async function inviteMore(user, groupId, userIds) {
  const me = user.user_id;
  const s = await requireKindOn('circle');
  const ids = [...new Set(userIds)];
  await requireMatches(me, ids);
  await consume(`groups:invite:${me}`, 20, DAY / 1000, 'GROUP_START_LIMIT', 'You’ve asked a lot of people today. Try again tomorrow.');
  const g = await prisma.$transaction(async (tx) => {
    await lockGroup(tx, groupId);
    const g = await groupFor(me, groupId, { db: tx });
    if (g.kind !== 'circle' || g.owner_user_id !== me) throw forbidden('GROUP_NOT_YOURS', 'Only the person who started this circle can do that');
    if (g.members.some((m) => ids.includes(m.user_id))) throw conflict('GROUP_ALREADY_ASKED', 'You already asked one of them');
    if (g.members.filter((m) => PRESENT.includes(m.status)).length + ids.length > s['groups.circle_max']) throw badRequest('GROUP_TOO_MANY', `A circle has room for ${s['groups.circle_max']} people, you included`);
    await tx.tbl_group_member.createMany({ data: ids.map((id) => ({ group_id: groupId, user_id: id, invited_by: me })) });
    return g;
  });
  await invited(groupId, ids, 'circle');
  changed(groupId, joinedOf(g));
}

// ─────────────────────────────────────────────── Answering an invitation

export async function answerInvite(user, groupId, { accept, withUserId }, now = new Date()) {
  const me = user.user_id;
  if (accept) await requireKindOn((await groupFor(me, groupId, { invited: true })).kind);
  const r = await prisma.$transaction(async (tx) => {
    await lockGroup(tx, groupId);
    const g = await groupFor(me, groupId, { invited: true, db: tx });
    const mine = of(g, me);
    if (mine.status === 'joined') return { g, done: true }; // a second tap
    const setMine = (data) => tx.tbl_group_member.update({ where: { group_id_user_id: { group_id: groupId, user_id: me } }, data });
    if (!accept) {
      await setMine({ status: 'declined' });
      if (g.kind === 'double_date') await endIn(tx, groupId, now);
      return { g, declined: true };
    }
    const role = roleOf(g, mine);
    const still = role === 'friend' ? (await friendIds(me, tx)).includes(mine.invited_by) : (await matchedWith(me, [mine.invited_by], tx)).size > 0;
    if (!still) throw gone();
    // Says nothing about who: they may not know that a person they blocked, or who blocked them, is in it.
    if (await blockedWithAny(me, joinedOf(g), tx)) throw forbidden('GROUP_CANT_JOIN', 'You can’t join this one');
    if (role === 'friend') {
      if (!withUserId) throw badRequest('GROUP_BRING', 'Choose which of your matches comes with you');
      if (!(await matchedWith(me, [withUserId], tx)).size) throw badRequest('GROUP_NOT_MATCH', 'You can only ask people you’re matched with');
      if (of(g, withUserId)) throw badRequest('GROUP_BRING_OTHER', 'Choose someone else for this one');
      await tx.tbl_group_member.create({ data: { group_id: groupId, user_id: withUserId, invited_by: me, side: 2 } });
    }
    await setMine({ status: 'joined', joined_at: now });
    await note(g, me, 'joined', tx);
    const opened = g.kind === 'double_date' && joinedOf(g).length + 1 === 4;
    if (opened) await tx.tbl_group.update({ where: { group_id: groupId }, data: { status: 'open' } });
    return { g, opened, brought: role === 'friend' ? withUserId : null, invitedBy: mine.invited_by };
  });
  if (r.done) return { joined: true };
  if (r.declined) {
    if (r.g.kind === 'double_date') await ended(r.g, me);
    else changed(groupId, [me, r.g.owner_user_id]);
    return { joined: false };
  }
  changed(groupId, [me, ...joinedOf(r.g)]);
  if (r.brought) await invited(groupId, [r.brought], 'double_date');
  if (r.opened) await Promise.all(joinedOf(r.g).map((id) => notify(id, { category: 'match', title: 'Your double date is on', body: 'Everyone said yes. Open it to say hi and pick a time.', deepLink: groupLink(groupId) })));
  else await notify(r.invitedBy, { category: 'match', title: 'Someone said yes', body: r.g.kind === 'circle' ? 'A match joined your circle.' : 'Your double date is one step closer.', deepLink: groupLink(groupId) });
  return { joined: true };
}

// ─────────────────────────────────────────────── Leaving and ending

const endIn = (tx, groupId, now) => tx.tbl_group.update({ where: { group_id: groupId }, data: { status: 'ended', ended_at: now } });

/** After it ended: screens close, and those who were in it are told, without saying why or who. */
async function ended(g, byId) {
  await endVoice(g.group_id);
  for (const m of g.members.filter((x) => PRESENT.includes(x.status))) emitToUser(m.user_id, 'group:ended', { groupId: g.group_id.toString() });
  const words = g.kind === 'circle' ? { title: 'A circle has ended', body: 'You can start one of your own any time.' } : { title: 'A double date is off', body: 'It won’t go ahead. You can plan another one any time.' };
  await Promise.all(joinedOf(g).filter((id) => id !== byId).map((id) => notify(id, { category: 'match', ...words, deepLink: LIST })));
}

/** Ends a group, whoever asks. False when it had ended already. */
async function endGroup(groupId, byId, now = new Date()) {
  const g = await prisma.$transaction(async (tx) => {
    await lockGroup(tx, groupId);
    const g = await tx.tbl_group.findFirst({ where: { group_id: groupId, status: { not: 'ended' } }, include: { members: true } });
    if (g) await endIn(tx, groupId, now);
    return g;
  });
  if (g) await ended(g, byId);
  return Boolean(g);
}

/** One member out, and the group goes on. To the others it always reads "left". False when they weren't in it. */
async function takeOut(groupId, userId, status) {
  const r = await prisma.$transaction(async (tx) => {
    await lockGroup(tx, groupId);
    const g = await tx.tbl_group.findFirst({ where: { group_id: groupId, status: { not: 'ended' } }, include: { members: true } });
    const m = g && of(g, userId);
    if (!m || !PRESENT.includes(m.status)) return null;
    await tx.tbl_group_member.update({ where: { group_id_user_id: { group_id: groupId, user_id: userId } }, data: { status } });
    if (m.status === 'joined') await note(g, userId, 'left', tx);
    return g;
  });
  if (!r) return false;
  await leaveVoiceRooms(userId, groupId);
  emitToUser(userId, 'group:ended', { groupId: groupId.toString() });
  changed(groupId, joinedOf(r).filter((id) => id !== userId));
  return true;
}

/** Whoever started a circle, or anyone in a double date, ends it by leaving. */
export async function leaveGroup(userId, groupId) {
  const g = await groupFor(userId, groupId);
  if (g.kind === 'double_date' || g.owner_user_id === userId) {
    await endGroup(groupId, userId);
    return { ended: true };
  }
  await takeOut(groupId, userId, 'left');
  return { ended: false };
}

/** The owner of a circle takes someone out, or takes an invitation back. They get no notification. */
export async function removeMember(userId, groupId, memberId) {
  const g = await groupFor(userId, groupId);
  if (g.kind !== 'circle' || g.owner_user_id !== userId) throw forbidden('GROUP_NOT_YOURS', 'Only the person who started this circle can do that');
  if (memberId === userId || !(await takeOut(groupId, memberId, 'removed'))) throw notFound();
}

export async function muteGroup(userId, groupId, muted) {
  await groupFor(userId, groupId);
  await prisma.tbl_group_member.update({ where: { group_id_user_id: { group_id: groupId, user_id: userId } }, data: { muted } });
}

// ─────────────────────────────────────────────── When something changes elsewhere

const bothIn = (a, b) => prisma.tbl_group.findMany({ where: { status: { not: 'ended' }, AND: [a, b].map((id) => ({ members: { some: { user_id: id, status: { in: PRESENT } } } })) }, include: { members: true } });

/** What was asked for is done already, so a problem here is logged and never shown as its failure. */
const quietly = (what, run) => ifMigrated(run).catch((err) => logger.error({ err, what }, 'groups could not be brought up to date'));

/** A circle is its owner's matches, and a double date two matches: without the match they are no longer in it together. */
export const afterUnmatch = (a, b) =>
  quietly('unmatch', async () => {
    for (const g of await bothIn(a, b)) {
      if (g.kind === 'double_date') {
        if (of(g, a).side === of(g, b).side) await endGroup(g.group_id, a);
      } else if (g.owner_user_id === a || g.owner_user_id === b) await takeOut(g.group_id, g.owner_user_id === a ? b : a, 'removed');
    }
  });

/** Nobody stays in a group with someone they blocked: the one who blocks leaves, or takes the other out of their own circle. */
export const afterBlock = (blockerId, blockedId) =>
  quietly('block', async () => {
    for (const g of await bothIn(blockerId, blockedId)) {
      if (g.kind === 'double_date') await endGroup(g.group_id, blockerId);
      else if (g.owner_user_id === blockerId) await takeOut(g.group_id, blockedId, 'removed');
      // One who was only asked can't join as long as the block lasts (answerInvite), so nobody has to leave for that.
      else if (g.owner_user_id === blockedId || [blockerId, blockedId].every((id) => of(g, id).status === 'joined')) await takeOut(g.group_id, blockerId, 'left');
    }
  });

/** Out of everything: a banned member, or an account about to be erased. */
export const leaveAllGroups = (userId) =>
  quietly('leave', async () => {
    const rows = await prisma.tbl_group.findMany({ where: { status: { not: 'ended' }, members: { some: { user_id: userId, status: { in: PRESENT } } } } });
    for (const g of rows) {
      if (g.kind === 'double_date' || g.owner_user_id === userId) await endGroup(g.group_id, userId);
      else await takeOut(g.group_id, userId, 'left');
    }
  });

/** Part of erasing an account: what they wrote, started, planned and answered, and who their friends were. */
export async function forgetGroups(tx, userId) {
  const mine = { user_id: userId };
  await tx.tbl_friend.deleteMany({ where: { OR: [{ user_low_id: userId }, { user_high_id: userId }] } });
  await tx.tbl_friend_code.deleteMany({ where: mine });
  await tx.tbl_group_plan.deleteMany({ where: { proposed_by: userId } });
  await tx.tbl_group_plan_answer.deleteMany({ where: mine });
  await tx.tbl_group_message.deleteMany({ where: { sender_user_id: userId } });
  await tx.tbl_group.deleteMany({ where: { owner_user_id: userId } });
  await tx.tbl_group_member.deleteMany({ where: mine });
}

/** For the member's copy of their data. Others are IDs, as everywhere in it. */
export async function groupsForExport(userId) {
  const [friends, rows, messages, plans, answers] = await Promise.all([
    prisma.tbl_friend.findMany({ where: { OR: [{ user_low_id: userId }, { user_high_id: userId }] }, orderBy: { friend_id: 'asc' } }),
    prisma.tbl_group_member.findMany({ where: { user_id: userId }, include: { group: true }, orderBy: { created_date: 'asc' } }),
    prisma.tbl_group_message.findMany({ where: { sender_user_id: userId, kind: 'text' }, orderBy: { group_message_id: 'asc' } }),
    prisma.tbl_group_plan.findMany({ where: { proposed_by: userId }, orderBy: { plan_id: 'asc' } }),
    prisma.tbl_group_plan_answer.findMany({ where: { user_id: userId }, orderBy: { plan_id: 'asc' } }),
  ]);
  return {
    friends: friends.map((f) => ({ memberId: (f.user_low_id === userId ? f.user_high_id : f.user_low_id).toString(), since: f.created_date })),
    groups: rows.map((m) => ({ groupId: m.group_id.toString(), kind: m.group.kind, startedByMe: m.group.owner_user_id === userId, ...(m.group.owner_user_id === userId ? { name: nameOf(m.group) } : {}), status: m.status, invitedAt: m.created_date, joinedAt: m.joined_at, endedAt: m.group.ended_at })),
    messages: messages.map((m) => ({ groupId: m.group_id.toString(), sentAt: m.created_date, text: messageText(m), deletedForEveryoneAt: m.unsent_at })),
    plans: plans.map((p) => ({ groupId: p.group_id.toString(), activity: p.activity, startsAt: p.starts_at, details: open(p.group_id, 'plan', p.details_enc), calledOffAt: p.called_off_at })),
    answers: answers.map((a) => ({ planId: a.plan_id.toString(), coming: a.coming, at: a.updated_date })),
  };
}

/** Scheduled: double dates not everyone agreed to in time, what was written in groups that ended, and old friend codes. */
export async function groupsSweep(now = new Date()) {
  const stale = await prisma.tbl_group.findMany({ where: { status: 'forming', created_date: { lt: new Date(now.getTime() - FORMING_DAYS * DAY) } }, select: { group_id: true }, take: 500 });
  for (const g of stale) await endGroup(g.group_id, null, now);
  const [old] = await Promise.all([
    prisma.tbl_group.deleteMany({ where: { status: 'ended', ended_at: { lt: new Date(now.getTime() - KEEP_DAYS * DAY) } } }),
    prisma.tbl_friend_code.deleteMany({ where: { expires_at: { lt: now } } }),
  ]);
  return { over: stale.length, deleted: old.count };
}
