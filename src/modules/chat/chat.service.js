import { Prisma } from '@prisma/client';
import { prisma } from '../../common/prisma.js';
import { redis } from '../../common/redis.js';
import { logger } from '../../common/logger.js';
import { metrics } from '../../common/metrics.js';
import { sealText } from '../../common/crypto.js';
import { badRequest, conflict, notFound, tooMany } from '../../common/errors.js';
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
import { isStoryReply, isVideo, storyOnMessage, VIDEO_TEXT, videoOnMessage } from './chat.cards.js';
import { callOutcome, callSummary, durationSeconds } from '../calls/call.format.js';
import { assertMediaAllowed, attachmentView, createAttachment, readyAttachment, resolveGif } from './chat.media.js';
import { hasFeature, requireFeature } from '../billing/billing.service.js';
import * as dates from './chat.dates.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { planCalledOff } from '../safety/dateCheckin.service.js';
import { activeNow, activeStatusOn } from './presence.js';
import { applyFilter, filterFor, filterReason, HIDDEN_PREVIEW } from './messageFilter.js';
import { coversChatPhotos } from '../privacy/privacy.service.js';

/** FR-MSG-10: a fixed set, so reactions can't carry their own messages. */
export const REACTIONS = ['❤️', '😂', '😮', '😢', '👍', '🔥'];

/** Everything a message view needs. */
export const messageInclude = {
  call: true,
  attachment: true,
  date_plan: true,
  reactions: { orderBy: { created_date: 'asc' } },
  reply_to: { include: { call: true, date_plan: true } },
  stars: { select: { user_id: true } },
};

/** Messages a member sees: not hidden by "Delete for me" (unsent ones stay as "This message was deleted"). */
export const visibleTo = (meId) => ({ is_deleted: false, NOT: { hidden_for_user_ids: { has: meId } } });

const memberCard = {
  include: {
    profile: true,
    preference: { select: { read_receipts_enabled: true, show_active_status: true } },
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

/** Whether `viewer` sees when their messages were read: both members allow it, and the viewer's plan includes it. */
export const receiptsFor = async (viewerId, a, b) => receiptsOn(a, b) && (await hasFeature(viewerId, 'readReceipts'));

/** A finished call as it appears in the chat, worded for the viewer. */
const callEntry = (c, viewerId) => ({
  callId: c.call_id.toString(),
  media: c.media,
  outcome: callOutcome(c, viewerId),
  durationSeconds: durationSeconds(c),
});

/** A gift (modules/gifts): a text message with the card's details beside it. The note is what follows the first line. */
export const isGift = (m) => (m.kind ?? 'text') === 'text' && Boolean(m.gif?.gift);

function giftOnMessage(m) {
  const [, ...note] = (decryptBody(m) ?? '').split('\n');
  return { ...m.gif.gift, note: note.join('\n') || null };
}

/** One line for a message: inbox previews and reply quotes. */
export function snippet(m, viewerId) {
  if (m.is_deleted) return 'Message unavailable';
  if (m.unsent_at) return m.sender_user_id === viewerId ? 'You deleted this message' : 'This message was deleted';
  if (m.call) return callSummary(m.call, viewerId);
  const text = decryptBody(m) || null;
  switch (m.kind) {
    case 'photo':
      return text ? `📷 ${text}` : '📷 Photo';
    case 'gif':
      return 'GIF';
    case 'voice':
      return '🎤 Voice message';
    case 'date':
      return dates.dateSnippet(m.date_plan);
    default:
      if (isVideo(m)) return VIDEO_TEXT;
      return isGift(m) ? (text?.replace('\n', ' · ') ?? null) : text;
  }
}

const reactionsView = (reactions, viewerId) => (reactions ?? []).map((r) => ({ emoji: r.emoji, mine: r.user_id === viewerId }));

export function messageView(m, viewerId, receipts) {
  const mine = m.sender_user_id === viewerId;
  const readAt = mine && !receipts ? null : m.read_at;
  if (m.unsent_at) {
    // "Delete for everyone": nothing of the content leaves the server.
    return {
      messageId: m.message_id.toString(),
      conversationId: m.conversation_id.toString(),
      senderId: m.sender_user_id.toString(),
      mine,
      clientMessageId: mine ? m.client_message_id : null,
      kind: 'deleted',
      body: null,
      attachment: null,
      gif: null,
      gift: null,
      video: null,
      story: null,
      date: null,
      replyTo: null,
      reactions: [],
      call: null,
      forwarded: false,
      starred: false,
      createdAt: m.created_date,
      unsentAt: m.unsent_at,
      status: mine ? (readAt ? 'read' : m.delivered_at ? 'delivered' : 'sent') : 'received',
      deliveredAt: m.delivered_at,
      readAt,
      warning: null,
    };
  }
  const kind = m.kind ?? 'text';
  return {
    messageId: m.message_id.toString(),
    conversationId: m.conversation_id.toString(),
    senderId: m.sender_user_id.toString(),
    mine,
    // Lets the sender's devices swap their pending copy for the stored message.
    clientMessageId: mine ? m.client_message_id : null,
    kind,
    // Text, a photo caption, or null (voice notes, GIFs, photos without a caption).
    body: m.call ? callSummary(m.call, viewerId) : kind === 'date' ? null : kind === 'text' ? decryptBody(m) : decryptBody(m) || null,
    attachment: kind === 'photo' || kind === 'voice' ? attachmentView(m.attachment, mine) : null,
    gif: kind === 'gif' ? m.gif : null,
    gift: isGift(m) ? giftOnMessage(m) : null,
    // A video recorded in the chat, or the story this message answers (see chat.cards.js).
    video: isVideo(m) ? videoOnMessage(m, mine) : null,
    story: isStoryReply(m) ? storyOnMessage(m, mine) : null,
    // "Plan a date" card: activity, time, place, and whether it was accepted (see chat.dates.js).
    date: kind === 'date' && m.date_plan ? dates.dateView(m.date_plan, m.conversation_id) : null,
    replyTo: m.reply_to && !m.reply_to.unsent_at
      ? { messageId: m.reply_to.message_id.toString(), mine: m.reply_to.sender_user_id === viewerId, kind: m.reply_to.kind, preview: snippet(m.reply_to, viewerId)?.slice(0, 120) ?? null }
      : null,
    reactions: reactionsView(m.reactions, viewerId),
    // A like note carried into the chat: what it was about ("Liked your photo" with the photo).
    likedItem: likedItemOnMessage(m.liked_item),
    forwarded: Boolean(m.forwarded),
    starred: (m.stars ?? []).some((x) => x.user_id === viewerId),
    // Set on call entries ("Missed video call"); the app draws these as call rows, not bubbles.
    call: m.call ? callEntry(m.call, viewerId) : null,
    createdAt: m.created_date,
    status: mine ? (readAt ? 'read' : m.delivered_at ? 'delivered' : 'sent') : 'received',
    deliveredAt: m.delivered_at,
    readAt,
    // Recipient-side safety warning (FR-SAFE-10); the sender is never told a message was flagged.
    warning: mine || m.call ? null : warningFor(m.safety_flags),
  };
}

function likedItemOnMessage(item) {
  if (!item?.type) return null;
  if (item.type === 'photo') return item.key ? { type: 'photo', url: photoUrl({ public_key: item.key }) } : null;
  return { type: 'prompt', prompt: item.prompt ?? null, answer: item.answer ?? null };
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
export async function participantView(meId, conversationId) {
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
      messages: { where: visibleTo(meId), orderBy: { message_id: 'desc' }, take: 1, include: messageInclude },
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
  const [unread, unreadTotal, seeReads, filter] = await Promise.all([
    ids.length
      ? prisma.tbl_message.groupBy({
          by: ['conversation_id'],
          where: { conversation_id: { in: ids }, sender_user_id: { not: meId }, read_at: null, is_deleted: false },
          _count: { _all: true },
        })
      : [],
    prisma.tbl_message.count({ where: { sender_user_id: { not: meId }, read_at: null, is_deleted: false, conversation: base } }),
    hasFeature(meId, 'readReceipts'),
    filterFor(meId),
  ]);
  const unreadBy = new Map(unread.map((u) => [u.conversation_id, u._count._all]));
  if (ids.length) await markDelivered(meId, ids);
  // "Active now" only between members who both show it.
  const shown = visible.map((c) => sides(c, meId)).filter(({ me, other }) => activeStatusOn(me, other)).map(({ other }) => other.user_id);
  const active = await activeNow(shown);

  return {
    unreadTotal,
    nextCursor: hasMore && last ? `${last.last_message_at.getTime()}_${last.conversation_id}` : null,
    items: visible.map((c) => {
      const { me, other } = sides(c, meId);
      const lastMessage = c.messages[0];
      const view = lastMessage ? messageView(lastMessage, meId, seeReads && receiptsOn(me, other)) : null;
      const hidden = view && !view.mine && !view.call && filterReason(filter, view.body) !== null;
      return {
        conversationId: c.conversation_id.toString(),
        matchId: c.match_id.toString(),
        matchedAt: c.match.matched_at,
        user: memberView(other),
        lastMessage: view && { messageId: view.messageId, mine: view.mine, kind: view.kind, preview: hidden ? HIDDEN_PREVIEW : snippet(lastMessage, meId)?.slice(0, 140) ?? null, createdAt: view.createdAt, status: view.status },
        unreadCount: unreadBy.get(c.conversation_id) ?? 0,
        muted: c.muted_user_ids.includes(meId),
        activeNow: active.has(other.user_id.toString()),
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
      ...visibleTo(meId),
      ...(before ? { message_id: { lt: before } } : after ? { message_id: { gt: after } } : {}),
    },
    orderBy: { message_id: after ? 'asc' : 'desc' },
    take: limit + 1,
    include: messageInclude,
  });
  const page = pageOf(rows, limit, (m) => m.message_id);
  await markDelivered(meId, [conversationId]);
  const [receipts, filter, cover] = await Promise.all([receiptsFor(meId, me, other), filterFor(meId), coversChatPhotos(meId)]);
  return {
    conversation: {
      conversationId: conv.conversation_id.toString(),
      matchId: conv.match_id.toString(),
      user: memberView(other),
      muted: conv.muted_user_ids.includes(meId),
      readReceipts: receipts,
      activeNow: activeStatusOn(me, other) && (await activeNow([other.user_id])).size > 0,
      matchedAt: conv.match.matched_at,
    },
    nextCursor: page.nextCursor,
    items: page.items.map((m) => coverPhoto(applyFilter(messageView(m, meId, receipts), filter), cover)),
  };
}

/** SRS §7.2: per-user burst and per-conversation limits, stricter for new accounts; breach pauses sending. */
export async function enforceSendLimits(user, conversationId, s) {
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

export async function findByClientId(meId, clientMessageId) {
  return prisma.tbl_message.findUnique({
    where: { sender_user_id_client_message_id: { sender_user_id: meId, client_message_id: clientMessageId } },
    include: messageInclude,
  });
}

/** Step 1 of sending a photo or voice note: checks, then a signed upload URL (see chat.media.js). */
export async function startAttachment(user, conversationId, input) {
  const { other } = await participantView(user.user_id, conversationId);
  if (await isBlockedEitherWay(user.user_id, other.user_id)) throw notFound();
  return createAttachment(user, { conversationId, other }, input);
}

/**
 * Sends a message (FR-MSG-01/02, 10, 13, 14): text; a photo (optionally with a caption) or voice note
 * uploaded with startAttachment; or a GIF. Any of them can reply to an earlier message. A retried send
 * with the same clientMessageId returns the original.
 *
 * `card` is for a text with something beside it (chat.cards.js): `prepare({ other, s })` checks it and returns the
 * details to store (`gif`) and, if needed, `onCreated(tx, messageId)`; `fixedText` says the text is ours, not theirs.
 */
export async function sendMessage(user, conversationId, { body, clientMessageId, attachmentId, gifId, replyToId }, card = null) {
  const meId = user.user_id;
  const s = await getSettings();
  const text = normalizeBody(body ?? '');
  if (attachmentId && gifId) throw badRequest('VALIDATION_FAILED', 'Send one photo, voice message or GIF at a time');
  if (!attachmentId && !gifId && !text) throw badRequest('MSG_EMPTY', 'Write a message first');
  if (gifId && text) throw badRequest('VALIDATION_FAILED', 'GIFs are sent on their own');
  if ([...text].length > s['messages.max_length']) throw badRequest('MSG_TOO_LONG', `Messages can be up to ${s['messages.max_length']} characters`);

  const { conv, me, other } = await participantView(meId, conversationId);
  const receipts = await receiptsFor(meId, me, other);
  if (clientMessageId) {
    const prior = await findByClientId(meId, clientMessageId);
    if (prior?.conversation_id === conversationId) return { message: messageView(prior, meId, receipts), duplicate: true };
    if (prior) throw badRequest('MSG_CLIENT_ID_REUSED', 'This message ID was already used');
  }
  if (await isBlockedEitherWay(meId, other.user_id)) throw notFound();
  if (replyToId) await requireFeature(meId, 'replies', 'Replying to a message is included with our paid plans. Upgrade to use it.');
  await enforceSendLimits(user, conversationId, s);

  if (text && !card?.fixedText && (await isMassMessage(meId, conversationId, text, s['messages.duplicate_conversation_limit']))) {
    metrics.messagesBlocked.inc({ reason: 'mass_messaging' });
    await recordSignals(meId, conversationId, `refused-${Date.now()}`, ['mass_messaging']).catch((err) => logger.error({ err }, 'signal recording failed'));
    throw tooMany('MSG_DUPLICATE_LIMIT', 'You have sent this same message to a lot of people. Try writing something personal.', 3600);
  }

  let kind = 'text';
  let attachment = null;
  let gif = null;
  let onCreated = null;
  if (card) {
    ({ gif, onCreated } = await card.prepare({ other, s }));
  } else if (attachmentId) {
    await assertMediaAllowed(conversationId, other, s);
    attachment = await readyAttachment(meId, conversationId, attachmentId);
    kind = attachment.kind;
    if (kind === 'voice' && text) throw badRequest('VALIDATION_FAILED', 'Voice messages are sent on their own');
  } else if (gifId) {
    gif = await resolveGif(meId, gifId);
    kind = 'gif';
  }
  if (replyToId) {
    const target = await prisma.tbl_message.findFirst({ where: { message_id: replyToId, conversation_id: conversationId, is_deleted: false, unsent_at: null } });
    if (!target) throw badRequest('MSG_REPLY_NOT_FOUND', 'The message you’re replying to is no longer available');
  }

  const flags = text ? analyzeMessage(text) : [];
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
          kind,
          gif: gif ?? undefined,
          reply_to_id: replyToId ?? null,
        },
      });
      if (attachment) {
        const linked = await tx.tbl_message_attachment.updateMany({ where: { attachment_id: attachment.attachment_id, message_id: null }, data: { message_id: created.message_id } });
        if (!linked.count) throw conflict('MEDIA_ALREADY_SENT', 'This was already sent');
      }
      if (onCreated) await onCreated(tx, created.message_id);
      await tx.tbl_conversation.update({ where: { conversation_id: conversationId }, data: { last_message_at: created.created_date } });
      return tx.tbl_message.findUnique({ where: { message_id: created.message_id }, include: messageInclude });
    });
  } catch (err) {
    // Two concurrent retries of the same send: the loser returns the winner's message.
    if (clientMessageId && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return { message: messageView(await findByClientId(meId, clientMessageId), meId, receipts), duplicate: true };
    }
    throw err;
  }

  await deliverNewMessage({ msg, meId, conv, other, receipts, flags });
  return { message: messageView(msg, meId, receipts), duplicate: false };
}

/** Privacy: "Cover photos in chat". A received photo or video starts covered, like one the check wasn't sure about, until they tap it. */
export function coverPhoto(view, cover) {
  if (!cover || view.mine) return view;
  if (view.video && !view.video.covered) return { ...view, video: { ...view.video, covered: true, coveredByChoice: true } };
  return view.attachment?.kind === 'photo' && !view.attachment.blurred ? { ...view, attachment: { ...view.attachment, blurred: true, coveredByChoice: true } } : view;
}

/** After a message is stored: realtime to both members, delivery receipt, notification, safety signals. */
export async function deliverNewMessage({ msg, meId, conv, other, receipts, flags }) {
  const conversationId = msg.conversation_id;
  metrics.messagesSent.inc();
  for (const flag of flags) metrics.messageSafetyFlags.inc({ flag });

  const id = conversationId.toString();
  emitToUser(meId, 'message:new', { conversationId: id, message: messageView(msg, meId, receipts) });
  const sentAt = Date.now();
  const theirs = coverPhoto(applyFilter(messageView(msg, other.user_id, receipts), await filterFor(other.user_id)), (msg.kind === 'photo' || isVideo(msg)) && (await coversChatPhotos(other.user_id)));
  deliverToUser(other.user_id, 'message:new', { conversationId: id, message: theirs })
    .then(async (acks) => {
      if (!acks) return;
      metrics.messageDeliverySeconds.observe((Date.now() - sentAt) / 1000);
      const deliveredAt = new Date();
      const r = await prisma.tbl_message.updateMany({ where: { message_id: msg.message_id, delivered_at: null }, data: { delivered_at: deliveredAt } });
      if (r.count) emitToUser(meId, 'message:delivered', { conversationId: id, messageIds: [msg.message_id.toString()], deliveredAt });
    })
    .catch((err) => logger.warn({ err }, 'delivery acknowledgement failed'));

  // Nothing for one their filter hides: it waits in the chat until they look.
  if (!conv.muted_user_ids.includes(other.user_id) && !theirs.filtered) {
    // Generic wording only: lock screens never show message content (FR-NOTIF-03).
    await notify(other.user_id, { category: 'message', title: 'New message', body: 'You have a new message from a match.', deepLink: `zuneio://chat/${id}`, replaceUnread: true });
  }
  await recordSignals(meId, conversationId, msg.message_id, flags).catch((err) => logger.error({ err }, 'signal recording failed'));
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
  if (r.count && (await receiptsFor(other.user_id, me, other))) emitToUser(other.user_id, 'message:read', payload);
  // Keeps unread badges in sync on the member's other devices.
  emitToUser(meId, 'conversation:read', payload);
  return { read: r.count };
}

/** FR-MSG-10: sets (or with null, removes) this member's reaction; both members' screens update. */
export async function react(meId, conversationId, messageId, emoji) {
  const { other } = await participantView(meId, conversationId);
  const msg = await prisma.tbl_message.findFirst({ where: { message_id: messageId, conversation_id: conversationId, is_deleted: false, unsent_at: null, call_id: null } });
  if (!msg) throw notFound();
  // Removing a reaction is always allowed, e.g. after a plan ends.
  if (emoji) await requireFeature(meId, 'reactions', 'Reactions are included with our paid plans. Upgrade to use them.');
  await consume(`react:${meId}`, 60, 60, 'RATE_LIMITED', 'Slow down a little');
  const key = { message_id_user_id: { message_id: messageId, user_id: meId } };
  if (emoji) {
    await prisma.tbl_message_reaction.upsert({ where: key, create: { message_id: messageId, user_id: meId, emoji }, update: { emoji, created_date: new Date() } });
  } else {
    await prisma.tbl_message_reaction.deleteMany({ where: { message_id: messageId, user_id: meId } });
  }
  const reactions = await prisma.tbl_message_reaction.findMany({ where: { message_id: messageId }, orderBy: { created_date: 'asc' } });
  const payload = (viewer) => ({ conversationId: conversationId.toString(), messageId: messageId.toString(), reactions: reactionsView(reactions, viewer) });
  emitToUser(meId, 'message:reaction', payload(meId));
  emitToUser(other.user_id, 'message:reaction', payload(other.user_id));
  return payload(meId);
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

/**
 * "Typing…": the app calls this every few seconds while the member types; the other member's
 * devices show it for a few seconds after each signal. At most one signal per member per chat
 * every 2 seconds is passed on, and nothing is stored.
 */
export async function signalTyping(meId, conversationId) {
  const { other } = await participantView(meId, conversationId);
  if (await isBlockedEitherWay(meId, other.user_id)) return { sent: false };
  const fresh = await redis.set(`chat:typing:${conversationId}:${meId}`, '1', 'PX', 2000, 'NX');
  if (fresh) emitToUser(other.user_id, 'conversation:typing', { conversationId: conversationId.toString(), userId: meId.toString() });
  return { sent: Boolean(fresh) };
}

/** Helpers the "Plan a date" module reuses, so a date card is sent exactly like any message. */
const messaging = { participantView, receiptsFor, findByClientId, messageView, messageInclude, enforceSendLimits, deliverNewMessage };

export const proposeDate = (user, conversationId, input) => dates.proposeDate(user, conversationId, input, messaging);
export const respondToDate = (meId, conversationId, planId, response) => dates.respondToDate(meId, conversationId, planId, response, messaging);
export async function cancelDate(meId, conversationId, planId) {
  const result = await dates.cancelDate(meId, conversationId, planId, messaging);
  await ifMigrated(() => planCalledOff(planId, meId));
  return result;
}
