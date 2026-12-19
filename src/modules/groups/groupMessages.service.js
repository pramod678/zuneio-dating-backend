import { Prisma } from '@prisma/client';
import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { badRequest, conflict, forbidden, notFound, tooMany } from '../../common/errors.js';
import { metrics } from '../../common/metrics.js';
import { getSettings } from '../../common/settings.js';
import { pageOf } from '../../common/validate.js';
import { emitToUser } from '../../realtime/socket.js';
import { analyzeMessage, isMassMessage, recordSignals, warningFor } from '../chat/chat.safety.js';
import { enforceSendLimits, normalizeBody } from '../chat/chat.service.js';
import { applyFilter, filterFor } from '../chat/messageFilter.js';
import { notify } from '../notifications/notifications.service.js';
import { groupFor, joinedOf, open, peopleFor, requireKindOn, seal } from './groups.common.js';

/**
 * Messages in a group: text only, with the checks of a one-to-one chat (limits, the same text sent around, warnings,
 * scam signals, each reader's own filter, encryption). `kind` other than text is a line about its sender.
 */
export const groupLink = (groupId) => `zuneio://group/${groupId}`;

export const messageText = (m) => open(m.group_id, 'message', m.body_enc);

export function messageView(m, viewerId, people) {
  const { userId, name } = people(m.sender_user_id);
  const mine = m.sender_user_id === viewerId;
  const unsent = m.unsent_at !== null;
  return {
    id: m.group_message_id.toString(),
    kind: m.kind,
    mine,
    sender: { userId, name },
    body: unsent || m.kind !== 'text' ? null : messageText(m),
    unsent,
    warning: mine || unsent ? null : warningFor(m.safety_flags),
    sentAt: m.created_date,
    // Their phone swaps its unsent copy for this one.
    ...(mine ? { clientMessageId: m.client_message_id } : {}),
  };
}

export async function listMessages(userId, groupId, { cursor, limit }) {
  const g = await groupFor(userId, groupId);
  const me = g.members.find((m) => m.user_id === userId);
  const rows = await prisma.tbl_group_message.findMany({
    // Someone who joins later doesn't read what was said before.
    where: { group_id: groupId, created_date: { gte: me.joined_at }, ...(cursor ? { group_message_id: { lt: BigInt(cursor) } } : {}) },
    orderBy: { group_message_id: 'desc' },
    take: limit + 1,
  });
  const { items, nextCursor } = pageOf(rows, limit, (m) => m.group_message_id);
  const [people, filter] = await Promise.all([peopleFor(userId, items.map((m) => m.sender_user_id)), filterFor(userId)]);
  return { nextCursor, items: items.map((m) => applyFilter(messageView(m, userId, people), filter)) };
}

const byClientId = (userId, id) => prisma.tbl_group_message.findUnique({ where: { sender_user_id_client_message_id: { sender_user_id: userId, client_message_id: id } } });

export async function sendGroupMessage(user, groupId, { body, clientMessageId }) {
  const me = user.user_id;
  const s = await getSettings();
  const text = normalizeBody(body ?? '');
  if (!text) throw badRequest('MSG_EMPTY', 'Write a message first');
  if ([...text].length > s['messages.max_length']) throw badRequest('MSG_TOO_LONG', `Messages can be up to ${s['messages.max_length']} characters`);
  const g = await groupFor(me, groupId);
  const mineOf = async (m) => messageView(m, me, await peopleFor(me, [me]));
  if (clientMessageId) {
    const prior = await byClientId(me, clientMessageId);
    if (prior?.group_id === groupId) return { message: await mineOf(prior), duplicate: true };
    if (prior) throw badRequest('MSG_CLIENT_ID_REUSED', 'This message ID was already used');
  }
  await requireKindOn(g.kind);
  if (g.status !== 'open') throw conflict('GROUP_FORMING', 'You can write here once everyone has said yes');
  if (joinedOf(g).length < 2) throw conflict('GROUP_EMPTY', 'Nobody has joined yet. You can write once someone has.');
  const chat = `g${groupId}`;
  await enforceSendLimits(user, chat, s);
  if (await isMassMessage(me, chat, text, s['messages.duplicate_conversation_limit'])) {
    metrics.messagesBlocked.inc({ reason: 'mass_messaging' });
    await recordSignals(me, chat, `refused-${Date.now()}`, ['mass_messaging']).catch((err) => logger.error({ err }, 'signal recording failed'));
    throw tooMany('MSG_DUPLICATE_LIMIT', 'You have sent this same message to a lot of people. Try writing something personal.', 3600);
  }
  const flags = analyzeMessage(text);
  let msg;
  try {
    msg = await prisma.$transaction(async (tx) => {
      const m = await tx.tbl_group_message.create({ data: { group_id: groupId, sender_user_id: me, body_enc: seal(groupId, 'message', text), safety_flags: flags, client_message_id: clientMessageId ?? null } });
      await tx.tbl_group.update({ where: { group_id: groupId }, data: { last_message_at: m.created_date } });
      await tx.tbl_group_member.update({ where: { group_id_user_id: { group_id: groupId, user_id: me } }, data: { last_read_id: m.group_message_id } });
      return m;
    });
  } catch (err) {
    // Two retries of the same send at once: the loser answers with the winner's message.
    if (clientMessageId && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return { message: await mineOf(await byClientId(me, clientMessageId)), duplicate: true };
    throw err;
  }
  metrics.messagesSent.inc();
  for (const flag of flags) metrics.messageSafetyFlags.inc({ flag });
  await deliver(g, msg);
  await recordSignals(me, chat, msg.group_message_id, flags).catch((err) => logger.error({ err }, 'signal recording failed'));
  return { message: await mineOf(msg), duplicate: false };
}

/** To everyone's open screens, and a notification for those who aren't looking. */
async function deliver(g, msg) {
  const groupId = g.group_id.toString();
  await Promise.all(
    g.members
      .filter((m) => m.status === 'joined')
      .map(async (m) => {
        const people = await peopleFor(m.user_id, [msg.sender_user_id]);
        const view = applyFilter(messageView(msg, m.user_id, people), m.user_id === msg.sender_user_id ? null : await filterFor(m.user_id));
        emitToUser(m.user_id, 'group:message', { groupId, message: view });
        if (m.user_id === msg.sender_user_id || m.muted || view.filtered) return;
        // Generic wording only: lock screens never show who wrote what.
        await notify(m.user_id, { category: 'message', title: 'New group message', body: 'You have a new message in a group.', deepLink: groupLink(groupId), replaceUnread: true });
      }),
  );
}

/** Adds a line like "Asha joined". Call with everyone who sees it, after the change itself. */
export async function note(g, senderId, kind, tx = prisma) {
  const m = await tx.tbl_group_message.create({ data: { group_id: g.group_id, sender_user_id: senderId, kind } });
  await tx.tbl_group.update({ where: { group_id: g.group_id }, data: { last_message_at: m.created_date } });
}

export async function readGroup(userId, groupId, upTo) {
  await groupFor(userId, groupId);
  await prisma.$transaction([
    prisma.tbl_group_member.updateMany({ where: { group_id: groupId, user_id: userId, last_read_id: { lt: upTo } }, data: { last_read_id: upTo } }),
    prisma.tbl_notification.updateMany({ where: { user_id: userId, deep_link: groupLink(groupId), read_at: null }, data: { read_at: new Date() } }),
  ]);
  // Their other devices.
  emitToUser(userId, 'group:read', { groupId: groupId.toString(), upTo: upTo.toString() });
}

/** "Delete for everyone", within the same time as in a chat. The encrypted row stays for safety reviews. */
export async function unsendGroupMessage(userId, groupId, messageId) {
  const g = await groupFor(userId, groupId);
  const m = await prisma.tbl_group_message.findFirst({ where: { group_message_id: messageId, group_id: groupId, kind: 'text', unsent_at: null } });
  if (!m) throw notFound('MSG_NOT_FOUND', 'This message is no longer available');
  if (m.sender_user_id !== userId) throw forbidden('MSG_DELETE_NOT_YOURS', 'You can only delete your own messages');
  const minutes = (await getSettings())['messages.unsend_window_minutes'];
  if (Date.now() - m.created_date.getTime() > minutes * 60_000) throw conflict('MSG_UNSEND_EXPIRED', 'It’s too late to delete this message');
  await prisma.tbl_group_message.update({ where: { group_message_id: messageId }, data: { unsent_at: new Date() } });
  for (const id of joinedOf(g)) emitToUser(id, 'group:unsent', { groupId: groupId.toString(), messageId: messageId.toString() });
}

/**
 * What a report about a group copies for the safety team: the reported message with a few before it
 * (`message:<id>`), or someone's last ones there (`group:<id>`). Also after leaving: that is when people report.
 */
export async function groupEvidence(reporterId, reportedId, ref) {
  const [, kind, id] = /^(message|group|voice):(\d{1,19})$/.exec(ref ?? '') ?? [];
  if (!kind) throw badRequest('SAFE_INVALID_CONTENT', 'Choose what to report');
  const group = { members: { some: { user_id: reporterId, joined_at: { not: null } } } };
  const line = (m, reported) => ({
    messageId: `group-${m.group_message_id}`,
    from: m.sender_user_id === reportedId ? 'reported' : m.sender_user_id === reporterId ? 'reporter' : 'someone else',
    reported,
    sentAt: m.created_date.toISOString(),
    text: messageText(m),
  });
  const before = (where, take) => prisma.tbl_group_message.findMany({ where: { kind: 'text', ...where }, orderBy: { group_message_id: 'desc' }, take });
  if (kind === 'message') {
    const m = await prisma.tbl_group_message.findFirst({ where: { group_message_id: BigInt(id), sender_user_id: reportedId, kind: 'text', group } });
    if (!m) throw notFound();
    return [...(await before({ group_id: m.group_id, group_message_id: { lt: m.group_message_id } }, 4)).reverse().map((x) => line(x, false)), line(m, true)];
  }
  const g = await prisma.tbl_group.findFirst({ where: { group_id: BigInt(id), ...group, AND: { members: { some: { user_id: reportedId } } } } });
  if (!g) throw notFound();
  const name = g.name_enc && g.owner_user_id === reportedId ? [{ messageId: `group-name-${g.group_id}`, from: 'reported', reported: true, sentAt: g.created_date.toISOString(), text: `[Name of the circle] ${open(g.group_id, 'name', g.name_enc)}` }] : [];
  const said = kind === 'voice' ? [{ messageId: `group-voice-${g.group_id}`, from: 'reported', reported: true, sentAt: new Date().toISOString(), text: '[In the voice room. What is said there isn’t recorded: see what the reporter wrote]' }] : [];
  return [...said, ...name, ...(await before({ group_id: g.group_id, sender_user_id: reportedId }, 5)).reverse().map((x) => line(x, true))];
}
