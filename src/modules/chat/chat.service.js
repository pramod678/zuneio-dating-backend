import { Prisma } from '@prisma/client';
import { prisma } from '../../common/prisma.js';
import { redis } from '../../common/redis.js';
import { logger } from '../../common/logger.js';
import { metrics } from '../../common/metrics.js';
import { sealText } from '../../common/crypto.js';
import { badRequest, notFound, tooMany } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { pageOf } from '../../common/validate.js';
import { deliverToUser, emitToUser } from '../../realtime/socket.js';
import { notify } from '../notifications/notifications.service.js';
import { photoUrl } from '../profiles/profile.serializer.js';
import { ageFromDob } from '../profiles/profile.helpers.js';
import { isBlockedEitherWay } from '../discovery/discovery.service.js';
import { analyzeMessage, isMassMessage, recordSignals, warningFor } from './chat.safety.js';
import { decryptBody, messageContext } from './message.codec.js';

const memberCard = {
  include: {
    profile: true,
    preference: { select: { read_receipts_enabled: true } },
    media: { where: { is_deleted: false, moderation_status: 'approved' }, orderBy: { display_order: 'asc' }, take: 1 },
  },
};

const participantWhere = (meId) => ({ OR: [{ user_low_id: meId }, { user_high_id: meId }] });

/** Trims, drops control and bidi-override characters (used for spoofing) and long blank runs. */
export function normalizeBody(raw) {
  return raw
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** FR-MSG-09 read receipts are reciprocal: either member turning them off hides read state for both. */
const receiptsOn = (a, b) => (a.preference?.read_receipts_enabled ?? true) && (b.preference?.read_receipts_enabled ?? true);

function messageView(m, viewerId, receipts) {
  const mine = m.sender_user_id === viewerId;
  const readAt = mine && !receipts ? null : m.read_at;
  return {
    messageId: m.message_id.toString(),
    conversationId: m.conversation_id.toString(),
    senderId: m.sender_user_id.toString(),
    mine,
    // Lets the sender's devices swap their pending copy for the stored message.
    clientMessageId: mine ? m.client_message_id : null,
    body: decryptBody(m),
    createdAt: m.created_date,
    status: mine ? (readAt ? 'read' : m.delivered_at ? 'delivered' : 'sent') : 'received',
    deliveredAt: m.delivered_at,
    readAt,
    // Recipient-side safety warning (FR-SAFE-10); the sender is never told a message was flagged.
    warning: mine ? null : warningFor(m.safety_flags),
  };
}

function memberView(u) {
  return {
    userId: u.user_id.toString(),
    displayName: u.profile?.display_name ?? 'Member',
    age: u.profile ? ageFromDob(u.profile.date_of_birth) : null,
    photoUrl: u.media?.[0] ? photoUrl(u.media[0]) : null,
  };
}

const sides = (conv, meId) =>
  conv.match.user_low_id === meId
    ? { me: conv.match.user_low, other: conv.match.user_high }
    : { me: conv.match.user_high, other: conv.match.user_low };

/**
 * Loads a conversation for one of its members. Closed conversations (unmatch, block),
 * deleted or banned counterparts and strangers all get the same 404 (SRS §7.3).
 */
async function participantView(meId, conversationId) {
  const conv = await prisma.tbl_conversation.findFirst({
    where: { conversation_id: conversationId, match: participantWhere(meId) },
    include: { match: { include: { user_low: memberCard, user_high: memberCard } } },
  });
  if (!conv) throw notFound();
  const { me, other } = sides(conv, meId);
  if (!conv.is_open || conv.match.status !== 'active' || other.is_deleted || other.banned_at) throw notFound();
  return { conv, me, other };
}

/** Marks messages from the counterpart as delivered and tells their senders (FR-MSG-03). */
async function markDelivered(meId, conversationIds) {
  const pending = await prisma.tbl_message.findMany({
    where: { conversation_id: { in: conversationIds }, sender_user_id: { not: meId }, delivered_at: null },
    select: { message_id: true, conversation_id: true, sender_user_id: true },
    take: 500,
  });
  if (!pending.length) return;
  const deliveredAt = new Date();
  await prisma.tbl_message.updateMany({ where: { message_id: { in: pending.map((m) => m.message_id) }, delivered_at: null }, data: { delivered_at: deliveredAt } });
  const byConversation = new Map();
  for (const m of pending) {
    const key = `${m.conversation_id}:${m.sender_user_id}`;
    if (!byConversation.has(key)) byConversation.set(key, { senderId: m.sender_user_id, conversationId: m.conversation_id.toString(), messageIds: [] });
    byConversation.get(key).messageIds.push(m.message_id.toString());
  }
  for (const { senderId, conversationId, messageIds } of byConversation.values()) {
    emitToUser(senderId, 'message:delivered', { conversationId, messageIds, deliveredAt });
  }
}

/** Inbox ordered by latest activity, with unread counts (FR-MSG-03). Cursor: "<epochMs>_<conversationId>". */
export async function listConversations(meId, { cursor, limit }) {
  const base = { is_open: true, match: { status: 'active', ...participantWhere(meId) } };
  let where = base;
  if (cursor) {
    const [ms, id] = cursor.split('_');
    const at = new Date(Number(ms));
    where = { AND: [base, { OR: [{ last_message_at: { lt: at } }, { last_message_at: at, conversation_id: { lt: BigInt(id) } }] }] };
  }
  const rows = await prisma.tbl_conversation.findMany({
    where,
    include: {
      match: { include: { user_low: memberCard, user_high: memberCard } },
      messages: { where: { is_deleted: false }, orderBy: { message_id: 'desc' }, take: 1 },
    },
    orderBy: [{ last_message_at: 'desc' }, { conversation_id: 'desc' }],
    take: limit + 1,
  });
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const last = pageRows.at(-1);
  const visible = pageRows.filter((c) => {
    const { other } = sides(c, meId);
    return !other.is_deleted && !other.banned_at;
  });

  const ids = visible.map((c) => c.conversation_id);
  const [unread, unreadTotal] = await Promise.all([
    ids.length
      ? prisma.tbl_message.groupBy({
          by: ['conversation_id'],
          where: { conversation_id: { in: ids }, sender_user_id: { not: meId }, read_at: null, is_deleted: false },
          _count: { _all: true },
        })
      : [],
    prisma.tbl_message.count({ where: { sender_user_id: { not: meId }, read_at: null, is_deleted: false, conversation: base } }),
  ]);
  const unreadBy = new Map(unread.map((u) => [u.conversation_id, u._count._all]));
  if (ids.length) await markDelivered(meId, ids);

  return {
    unreadTotal,
    nextCursor: hasMore && last ? `${last.last_message_at.getTime()}_${last.conversation_id}` : null,
    items: visible.map((c) => {
      const { me, other } = sides(c, meId);
      const lastMessage = c.messages[0];
      const view = lastMessage ? messageView(lastMessage, meId, receiptsOn(me, other)) : null;
      return {
        conversationId: c.conversation_id.toString(),
        matchId: c.match_id.toString(),
        matchedAt: c.match.matched_at,
        user: memberView(other),
        lastMessage: view && { messageId: view.messageId, mine: view.mine, preview: view.body?.slice(0, 140) ?? null, createdAt: view.createdAt, status: view.status },
        unreadCount: unreadBy.get(c.conversation_id) ?? 0,
        muted: c.muted_user_ids.includes(meId),
        lastActivityAt: c.last_message_at,
      };
    }),
  };
}

/** Message history, newest first (`before`), or a catch-up page after a reconnect (`after`, oldest first). */
export async function getMessages(meId, conversationId, { before, after, limit }) {
  const { conv, me, other } = await participantView(meId, conversationId);
  const rows = await prisma.tbl_message.findMany({
    where: {
      conversation_id: conversationId,
      is_deleted: false,
      ...(before ? { message_id: { lt: before } } : after ? { message_id: { gt: after } } : {}),
    },
    orderBy: { message_id: after ? 'asc' : 'desc' },
    take: limit + 1,
  });
  const page = pageOf(rows, limit, (m) => m.message_id);
  await markDelivered(meId, [conversationId]);
  const receipts = receiptsOn(me, other);
  return {
    conversation: {
      conversationId: conv.conversation_id.toString(),
      matchId: conv.match_id.toString(),
      user: memberView(other),
      muted: conv.muted_user_ids.includes(meId),
      readReceipts: receipts,
    },
    nextCursor: page.nextCursor,
    items: page.items.map((m) => messageView(m, meId, receipts)),
  };
}

/** SRS §7.2: per-user burst and per-conversation limits, stricter for new accounts; breach pauses sending. */
async function enforceSendLimits(user, conversationId, s) {
  const blockKey = `msg:block:${user.user_id}`;
  const blockedFor = await redis.ttl(blockKey);
  if (blockedFor > 0) throw tooMany('MSG_SEND_BLOCKED', 'Sending is paused for a few minutes because you sent messages very quickly.', blockedFor);

  const ageMs = user.created_date ? Date.now() - user.created_date.getTime() : 0;
  const isNew = ageMs < s['messages.new_account_days'] * 86_400_000;
  try {
    await consume(`msg:burst:${user.user_id}`, isNew ? s['messages.new_account_burst_per_minute'] : s['messages.burst_per_minute'], 60);
    await consume(`msg:conv:${user.user_id}:${conversationId}`, s['messages.per_conversation_per_minute'], 60);
  } catch (err) {
    if (err.status !== 429) throw err;
    const seconds = s['messages.send_block_minutes'] * 60;
    await redis.set(blockKey, '1', 'EX', seconds);
    metrics.messagesBlocked.inc({ reason: 'rate_limit' });
    throw tooMany('MSG_SEND_BLOCKED', `You are sending messages very quickly. Sending is paused for ${s['messages.send_block_minutes']} minutes.`, seconds);
  }
}

async function findByClientId(meId, clientMessageId) {
  return prisma.tbl_message.findUnique({ where: { sender_user_id_client_message_id: { sender_user_id: meId, client_message_id: clientMessageId } } });
}

/** Sends a text message (FR-MSG-01/02). A retried send with the same clientMessageId returns the original. */
export async function sendMessage(user, conversationId, { body, clientMessageId }) {
  const meId = user.user_id;
  const s = await getSettings();
  const text = normalizeBody(body);
  if (!text) throw badRequest('MSG_EMPTY', 'Write a message first');
  if ([...text].length > s['messages.max_length']) throw badRequest('MSG_TOO_LONG', `Messages can be up to ${s['messages.max_length']} characters`);

  const { conv, me, other } = await participantView(meId, conversationId);
  const receipts = receiptsOn(me, other);
  if (clientMessageId) {
    const prior = await findByClientId(meId, clientMessageId);
    if (prior?.conversation_id === conversationId) return { message: messageView(prior, meId, receipts), duplicate: true };
    if (prior) throw badRequest('MSG_CLIENT_ID_REUSED', 'This message ID was already used');
  }
  if (await isBlockedEitherWay(meId, other.user_id)) throw notFound();
  await enforceSendLimits(user, conversationId, s);

  if (await isMassMessage(meId, conversationId, text, s['messages.duplicate_conversation_limit'])) {
    metrics.messagesBlocked.inc({ reason: 'mass_messaging' });
    await recordSignals(meId, conversationId, `refused-${Date.now()}`, ['mass_messaging']).catch((err) => logger.error({ err }, 'signal recording failed'));
    throw tooMany('MSG_DUPLICATE_LIMIT', 'You have sent this same message to a lot of people. Try writing something personal.', 3600);
  }

  const flags = analyzeMessage(text);
  let msg;
  try {
    msg = await prisma.$transaction(async (tx) => {
      const created = await tx.tbl_message.create({
        data: {
          conversation_id: conversationId,
          sender_user_id: meId,
          body_enc: sealText(text, messageContext(conversationId)),
          client_message_id: clientMessageId ?? null,
          safety_flags: flags,
        },
      });
      await tx.tbl_conversation.update({ where: { conversation_id: conversationId }, data: { last_message_at: created.created_date } });
      return created;
    });
  } catch (err) {
    // Two concurrent retries of the same send: the loser returns the winner's message.
    if (clientMessageId && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return { message: messageView(await findByClientId(meId, clientMessageId), meId, receipts), duplicate: true };
    }
    throw err;
  }

  metrics.messagesSent.inc();
  for (const flag of flags) metrics.messageSafetyFlags.inc({ flag });

  const id = conversationId.toString();
  emitToUser(meId, 'message:new', { conversationId: id, message: messageView(msg, meId, receipts) });
  const sentAt = Date.now();
  deliverToUser(other.user_id, 'message:new', { conversationId: id, message: messageView(msg, other.user_id, receipts) })
    .then(async (acks) => {
      if (!acks) return;
      metrics.messageDeliverySeconds.observe((Date.now() - sentAt) / 1000);
      const deliveredAt = new Date();
      const r = await prisma.tbl_message.updateMany({ where: { message_id: msg.message_id, delivered_at: null }, data: { delivered_at: deliveredAt } });
      if (r.count) emitToUser(meId, 'message:delivered', { conversationId: id, messageIds: [msg.message_id.toString()], deliveredAt });
    })
    .catch((err) => logger.warn({ err }, 'delivery acknowledgement failed'));

  if (!conv.muted_user_ids.includes(other.user_id)) {
    // Generic wording only: lock screens never show message content (FR-NOTIF-03).
    await notify(other.user_id, { category: 'message', title: 'New message', body: 'You have a new message from a match.', deepLink: `zuneio://chat/${id}`, replaceUnread: true });
  }
  await recordSignals(meId, conversationId, msg.message_id, flags).catch((err) => logger.error({ err }, 'signal recording failed'));
  return { message: messageView(msg, meId, receipts), duplicate: false };
}

/** Marks the counterpart's messages up to `upToMessageId` as read. */
export async function markRead(meId, conversationId, upToMessageId) {
  const { me, other } = await participantView(meId, conversationId);
  const readAt = new Date();
  const scope = { conversation_id: conversationId, sender_user_id: other.user_id, message_id: { lte: upToMessageId } };
  const [r] = await prisma.$transaction([
    prisma.tbl_message.updateMany({ where: { ...scope, read_at: null }, data: { read_at: readAt } }),
    prisma.tbl_message.updateMany({ where: { ...scope, delivered_at: null }, data: { delivered_at: readAt } }),
    prisma.tbl_notification.updateMany({ where: { user_id: meId, deep_link: `zuneio://chat/${conversationId}`, read_at: null }, data: { read_at: readAt } }),
  ]);
  const payload = { conversationId: conversationId.toString(), upToMessageId: upToMessageId.toString(), readAt };
  if (r.count && receiptsOn(me, other)) emitToUser(other.user_id, 'message:read', payload);
  // Keeps unread badges in sync on the member's other devices.
  emitToUser(meId, 'conversation:read', payload);
  return { read: r.count };
}

/** FR-MSG-04: notification control from inside a conversation. */
export async function setMuted(meId, conversationId, muted) {
  await participantView(meId, conversationId);
  if (muted) {
    await prisma.$executeRaw`UPDATE "tbl_conversation" SET "muted_user_ids" = array_append(array_remove(COALESCE("muted_user_ids", '{}'::bigint[]), ${meId}::bigint), ${meId}::bigint) WHERE "conversation_id" = ${conversationId}`;
  } else {
    await prisma.$executeRaw`UPDATE "tbl_conversation" SET "muted_user_ids" = array_remove(COALESCE("muted_user_ids", '{}'::bigint[]), ${meId}::bigint) WHERE "conversation_id" = ${conversationId}`;
  }
  return { muted };
}

/** FR-MSG-08: optional, editable starters built from shared interests and the other member's prompts. */
export async function icebreakers(meId, matchId) {
  const match = await prisma.tbl_match_master.findFirst({ where: { match_id: matchId, status: 'active', ...participantWhere(meId) } });
  if (!match) throw notFound();
  const otherId = match.user_low_id === meId ? match.user_high_id : match.user_low_id;
  const [mine, theirs, prompts, templates] = await Promise.all([
    prisma.tbl_user_interest.findMany({ where: { user_id: meId }, select: { interest_id: true } }),
    prisma.tbl_user_interest.findMany({ where: { user_id: otherId }, include: { interest: true } }),
    prisma.tbl_user_prompt_answer.findMany({ where: { user_id: otherId, moderation_status: 'approved' }, include: { prompt: true }, orderBy: { display_order: 'asc' } }),
    prisma.tbl_icebreaker_master.findMany({ where: { is_activated: true, is_deleted: false }, orderBy: { display_order: 'asc' } }),
  ]);
  const mineIds = new Set(mine.map((i) => i.interest_id));
  const shared = theirs.filter((i) => mineIds.has(i.interest_id)).map((i) => i.interest.name);
  const promptTexts = prompts.map((p) => p.prompt.prompt_text);

  let si = 0;
  let pi = 0;
  const suggestions = [];
  for (const { template } of templates) {
    if (template.includes('{interest}') && !shared.length) continue;
    if (template.includes('{prompt}') && !promptTexts.length) continue;
    suggestions.push(
      template.replace('{interest}', () => shared[si++ % shared.length].toLowerCase()).replace('{prompt}', () => promptTexts[pi++ % promptTexts.length]),
    );
    if (suggestions.length === 5) break;
  }
  return { sharedInterests: shared, suggestions };
}
