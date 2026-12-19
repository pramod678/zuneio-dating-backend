import crypto from 'node:crypto';
import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { metrics } from '../../common/metrics.js';
import { sealText } from '../../common/crypto.js';
import { AppError, badRequest, forbidden, notFound, tooMany } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { storage } from '../../providers/index.js';
import { emitToUser } from '../../realtime/socket.js';
import { isBlockedEitherWay } from '../discovery/discovery.service.js';
import { requireFeature } from '../billing/billing.service.js';
import { analyzeMessage, isMassMessage } from './chat.safety.js';
import { decryptBody, messageContext } from './message.codec.js';
import { assertMediaAllowed } from './chat.media.js';
import { isVideo } from './chat.cards.js';
import { deliverNewMessage, enforceSendLimits, isGift, messageInclude, messageView, participantView, receiptsFor, visibleTo } from './chat.service.js';

/**
 * WhatsApp-style message actions: forward, delete for me, delete for everyone, and star.
 *
 * Privacy and safety on a dating app:
 * - Photos and voice notes you *received* can't be forwarded unless `messages.forward_received_media` is on.
 * - "Delete for everyone" hides the message from both members, but the stored (encrypted) row stays for
 *   reports and safety review for the normal retention period, so unsending can't hide abuse.
 */

const FEATURE_FOR_KIND = {
  photo: ['chatPhotos', 'Sending photos is included with our paid plans. Upgrade to forward one.'],
  voice: ['voiceMessages', 'Voice messages are included with our paid plans. Upgrade to forward one.'],
  gif: ['gifs', 'GIFs are included with our paid plans. Upgrade to forward them.'],
};

/** A message this member can act on: in this conversation, visible to them, not a call entry. */
async function ownVisibleMessage(meId, conversationId, messageId, { allowUnsent = false } = {}) {
  const msg = await prisma.tbl_message.findFirst({
    where: { message_id: messageId, conversation_id: conversationId, ...visibleTo(meId), call_id: null, ...(allowUnsent ? {} : { unsent_at: null }) },
    include: messageInclude,
  });
  if (!msg) throw notFound('MSG_NOT_FOUND', 'This message is no longer available');
  return msg;
}

// ─────────────────────────────────────────────── Forward

/**
 * Forwards one message to up to `messages.forward_max_chats` of the member's other conversations.
 * Each copy is a new message from the member (marked "Forwarded") and goes through the same checks as
 * a normal send: plan features, "media after reply", rate limits, mass-messaging and safety scanning.
 * Returns one result per chat, so one refused chat doesn't stop the others.
 */
export async function forwardMessage(user, conversationId, messageId, targetIds) {
  const meId = user.user_id;
  const s = await getSettings();
  await participantView(meId, conversationId);
  const msg = await ownVisibleMessage(meId, conversationId, messageId);
  const targets = [...new Set(targetIds.map(String))].map(BigInt);
  if (!targets.length) throw badRequest('VALIDATION_FAILED', 'Choose a chat to forward to');
  if (targets.length > s['messages.forward_max_chats']) {
    throw badRequest('MSG_FORWARD_TOO_MANY', `You can forward to up to ${s['messages.forward_max_chats']} chats at a time`);
  }

  const kind = msg.kind;
  const mine = msg.sender_user_id === meId;
  if ((kind === 'photo' || kind === 'voice') && !mine && !s['messages.forward_received_media']) {
    throw forbidden('MSG_FORWARD_NOT_ALLOWED', 'Photos and voice messages you received can’t be forwarded, to protect the sender’s privacy.');
  }
  if ((kind === 'photo' || kind === 'voice') && (msg.attachment?.status !== 'ready' || !msg.attachment.storage_key)) {
    throw badRequest('MSG_FORWARD_NOT_ALLOWED', 'This can’t be forwarded');
  }
  if (FEATURE_FOR_KIND[kind]) await requireFeature(meId, ...FEATURE_FOR_KIND[kind]);
  const text = decryptBody(msg) ?? '';
  // A gift is paid for and meant for one person; a copy of its text would pass for another. A video was recorded for one person too.
  if (kind === 'date' || isGift(msg) || isVideo(msg) || (kind === 'text' && !text)) throw badRequest('MSG_FORWARD_NOT_ALLOWED', 'This message can’t be forwarded');

  const results = [];
  for (const target of targets) {
    try {
      if (target === conversationId) throw badRequest('MSG_FORWARD_SAME_CHAT', 'This message is already in this chat');
      const message = await forwardOne(user, msg, kind, text, target, s);
      results.push({ conversationId: target.toString(), ok: true, message });
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      results.push({ conversationId: target.toString(), ok: false, code: err.code, message: err.message });
    }
  }
  return { results };
}

async function forwardOne(user, source, kind, text, conversationId, s) {
  const meId = user.user_id;
  const { conv, me, other } = await participantView(meId, conversationId);
  if (await isBlockedEitherWay(meId, other.user_id)) throw notFound();
  if (kind === 'photo' || kind === 'voice') await assertMediaAllowed(conversationId, other, s);
  await enforceSendLimits(user, conversationId, s);
  if (text && (await isMassMessage(meId, conversationId, text, s['messages.duplicate_conversation_limit']))) {
    metrics.messagesBlocked.inc({ reason: 'mass_messaging' });
    throw tooMany('MSG_DUPLICATE_LIMIT', 'You have sent this same message to a lot of people. Try writing something personal.', 3600);
  }

  // Media is copied, so each conversation's files stay separate (deleting one chat never breaks another).
  let attachmentData = null;
  if (kind === 'photo' || kind === 'voice') {
    const a = source.attachment;
    const key = `chat/${conversationId}/${crypto.randomUUID()}.${kind === 'voice' ? 'm4a' : 'jpg'}`;
    await storage.write(key, await storage.read(a.storage_key));
    attachmentData = {
      conversation_id: conversationId,
      uploader_user_id: meId,
      kind: a.kind,
      status: 'ready',
      // Never uploaded to: forwarded files are copied straight to their final key.
      quarantine_key: `forwarded/${crypto.randomUUID()}`,
      storage_key: key,
      mime_type: a.mime_type,
      size_bytes: a.size_bytes,
      width: a.width,
      height: a.height,
      duration_ms: a.duration_ms,
      waveform: a.waveform,
      safety_check: a.safety_check,
    };
  }

  const flags = text ? analyzeMessage(text) : [];
  const msg = await prisma.$transaction(async (tx) => {
    const created = await tx.tbl_message.create({
      data: {
        conversation_id: conversationId,
        sender_user_id: meId,
        body_enc: sealText(kind === 'voice' || kind === 'gif' ? '' : text, messageContext(conversationId)),
        safety_flags: flags,
        kind,
        gif: kind === 'gif' ? source.gif : undefined,
        forwarded: true,
      },
    });
    if (attachmentData) await tx.tbl_message_attachment.create({ data: { ...attachmentData, message_id: created.message_id } });
    await tx.tbl_conversation.update({ where: { conversation_id: conversationId }, data: { last_message_at: created.created_date } });
    return tx.tbl_message.findUnique({ where: { message_id: created.message_id }, include: messageInclude });
  });
  const receipts = await receiptsFor(meId, me, other);
  await deliverNewMessage({ msg, meId, conv, other, receipts, flags });
  return messageView(msg, meId, receipts);
}

// ─────────────────────────────────────────────── Delete

/**
 * `me`: removes the message from this member's view only (any message, theirs or yours).
 * `everyone`: your own message, within `messages.unsend_window_minutes`, becomes "This message was
 * deleted" for both members. Reactions on it are removed; the encrypted row is kept for safety review.
 */
export async function deleteMessage(meId, conversationId, messageId, scope) {
  const { other } = await participantView(meId, conversationId);
  const msg = await ownVisibleMessage(meId, conversationId, messageId, { allowUnsent: scope === 'me' });
  const id = conversationId.toString();
  if (scope === 'me') {
    await prisma.tbl_message.update({ where: { message_id: messageId }, data: { hidden_for_user_ids: { push: meId } } });
    await prisma.tbl_message_star.deleteMany({ where: { user_id: meId, message_id: messageId } });
    // The member's other devices.
    emitToUser(meId, 'message:deleted', { conversationId: id, messageId: messageId.toString(), scope: 'me' });
    return { deleted: true, scope };
  }

  if (msg.sender_user_id !== meId) throw forbidden('MSG_DELETE_NOT_YOURS', 'You can only delete your own messages for everyone');
  const s = await getSettings();
  const windowMs = s['messages.unsend_window_minutes'] * 60_000;
  if (!windowMs || Date.now() - msg.created_date.getTime() > windowMs) {
    throw forbidden('MSG_DELETE_TOO_LATE', 'This message is too old to delete for everyone. You can still delete it for yourself.');
  }
  const unsent = await prisma.$transaction(async (tx) => {
    await tx.tbl_message_reaction.deleteMany({ where: { message_id: messageId } });
    await tx.tbl_message.update({ where: { message_id: messageId }, data: { unsent_at: new Date() } });
    return tx.tbl_message.findUnique({ where: { message_id: messageId }, include: messageInclude });
  });
  logger.info({ messageId: messageId.toString() }, 'message deleted for everyone');
  for (const viewer of [meId, other.user_id]) {
    emitToUser(viewer, 'message:deleted', { conversationId: id, messageId: messageId.toString(), scope: 'everyone', message: messageView(unsent, viewer, false) });
  }
  return { deleted: true, scope, message: messageView(unsent, meId, false) };
}

// ─────────────────────────────────────────────── Star

export async function setStarred(meId, conversationId, messageId, starred) {
  await participantView(meId, conversationId);
  await ownVisibleMessage(meId, conversationId, messageId);
  if (starred) {
    await prisma.tbl_message_star.upsert({ where: { user_id_message_id: { user_id: meId, message_id: messageId } }, create: { user_id: meId, message_id: messageId }, update: {} });
  } else {
    await prisma.tbl_message_star.deleteMany({ where: { user_id: meId, message_id: messageId } });
  }
  return { messageId: messageId.toString(), starred };
}

/** Starred messages, newest star first; optionally one conversation's. Ended conversations drop out. */
export async function listStarred(meId, { conversationId, limit }) {
  const rows = await prisma.tbl_message_star.findMany({
    where: {
      user_id: meId,
      message: {
        ...visibleTo(meId),
        unsent_at: null,
        ...(conversationId ? { conversation_id: conversationId } : {}),
        conversation: { is_open: true, match: { status: 'active', OR: [{ user_low_id: meId }, { user_high_id: meId }] } },
      },
    },
    include: { message: { include: { ...messageInclude, conversation: { include: { match: { include: { user_low: { include: { profile: true } }, user_high: { include: { profile: true } } } } } } } } },
    orderBy: { created_date: 'desc' },
    take: limit,
  });
  return {
    items: rows.map((r) => {
      const m = r.message.conversation.match;
      const other = m.user_low_id === meId ? m.user_high : m.user_low;
      return {
        starredAt: r.created_date,
        conversationId: r.message.conversation_id.toString(),
        chatName: other.profile?.display_name ?? 'Member',
        message: messageView(r.message, meId, false),
      };
    }),
  };
}
