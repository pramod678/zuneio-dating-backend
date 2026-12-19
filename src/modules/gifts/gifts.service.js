import { Prisma } from '@prisma/client';
import { prisma } from '../../common/prisma.js';
import { metrics } from '../../common/metrics.js';
import { logger } from '../../common/logger.js';
import { sealText } from '../../common/crypto.js';
import { badRequest, forbidden, notFound, tooMany } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { getSettings } from '../../common/settings.js';
import { consumeCredits, creditBalances } from '../billing/billing.service.js';
import { analyzeMessage, isMassMessage, recordSignals } from '../chat/chat.safety.js';
import { messageContext } from '../chat/message.codec.js';
import { isBlockedEitherWay } from '../discovery/discovery.service.js';
import * as chat from '../chat/chat.service.js';

/**
 * Gifts: a picture card one match sends another in their chat, paid for with gift credits. A gift has no cash
 * value: it can't be sold, sent on or turned back into credits, and unsending one doesn't return them.
 *
 * It is stored as an ordinary text message ("🎁 Rose 🌹" and the note), so app versions without gifts still show
 * what arrived, and reports, the message filter and data export treat it like any other message.
 */
export const TONES = ['rose', 'amber', 'mint', 'sky', 'violet', 'slate'];
const DAY = 86_400_000;

export const giftItemView = (g) => ({ id: g.gift_id.toString(), name: g.name, art: g.art, tone: g.tone, cost: g.cost });

const requireOn = (s) => {
  if (s['gifts.enabled'] !== 1) throw forbidden('GIFTS_OFF', 'Gifts aren’t available at the moment');
};

/** What can be sent now, cheapest first within the order staff chose, and what the member has to spend. */
export async function giftShop(userId) {
  const s = await getSettings();
  requireOn(s);
  const [items, credits, sentToday] = await Promise.all([
    ifMigrated(() => prisma.tbl_gift_item.findMany({ where: { is_activated: true }, orderBy: [{ display_order: 'asc' }, { cost: 'asc' }, { gift_id: 'asc' }], take: 200 }), []),
    creditBalances(userId),
    ifMigrated(() => prisma.tbl_gift_sent.count({ where: { sender_user_id: userId, created_date: { gte: new Date(Date.now() - DAY) } } }), 0),
  ]);
  return { items: items.map(giftItemView), credits: credits.gift, noteMax: s['gifts.note_max'], leftToday: Math.max(0, s['gifts.daily_max'] - sentToday) };
}

/**
 * Sends a gift. The credits, the message and the record of it are one transaction: a gift is never paid for
 * without arriving. A retry with the same clientMessageId returns the first one and takes nothing.
 */
export async function sendGift(user, conversationId, { giftId, note, clientMessageId }) {
  const meId = user.user_id;
  const s = await getSettings();
  requireOn(s);
  const text = chat.normalizeBody(note ?? '').replace(/\s*\n\s*/g, ' ');
  if ([...text].length > s['gifts.note_max']) throw badRequest('MSG_TOO_LONG', `Notes can be up to ${s['gifts.note_max']} characters`);

  const { conv, me, other } = await chat.participantView(meId, conversationId);
  const receipts = await chat.receiptsFor(meId, me, other);
  const answer = async (msg, duplicate) => ({ message: chat.messageView(msg, meId, receipts), duplicate, credits: (await creditBalances(meId)).gift });
  if (clientMessageId) {
    const prior = await chat.findByClientId(meId, clientMessageId);
    if (prior?.conversation_id === conversationId) return answer(prior, true);
    if (prior) throw badRequest('MSG_CLIENT_ID_REUSED', 'This message ID was already used');
  }
  if (await isBlockedEitherWay(meId, other.user_id)) throw notFound();
  const gift = await ifMigrated(() => prisma.tbl_gift_item.findFirst({ where: { gift_id: giftId, is_activated: true } }), null);
  if (!gift) throw notFound('GIFT_NOT_FOUND', 'This gift isn’t available any more');
  await chat.enforceSendLimits(user, conversationId, s);
  // Only what they wrote: sending the same rose to three matches is their business, the same pitch isn't.
  if (text && (await isMassMessage(meId, conversationId, text, s['messages.duplicate_conversation_limit']))) {
    metrics.messagesBlocked.inc({ reason: 'mass_messaging' });
    await recordSignals(meId, conversationId, `refused-${Date.now()}`, ['mass_messaging']).catch((err) => logger.error({ err }, 'signal recording failed'));
    throw tooMany('MSG_DUPLICATE_LIMIT', 'You have sent this same note to a lot of people. Try writing something personal.', 3600);
  }

  const flags = text ? analyzeMessage(text) : [];
  const now = new Date();
  let msg;
  try {
    msg = await prisma.$transaction(async (tx) => {
      // One gift at a time for each sender, so the daily limit holds.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_038}::int, ${Number(meId % 2147483647n)}::int)`;
      const today = await tx.tbl_gift_sent.count({ where: { sender_user_id: meId, created_date: { gte: new Date(now.getTime() - DAY) } } });
      if (today >= s['gifts.daily_max']) throw tooMany('GIFT_DAILY_LIMIT', `You can send up to ${s['gifts.daily_max']} gifts a day`, 3600);
      if (!(await consumeCredits(tx, meId, 'gift', gift.cost, now))) throw badRequest('BILLING_NO_CREDITS', 'You don’t have enough gift credits for this one');
      const created = await tx.tbl_message.create({
        data: {
          conversation_id: conversationId,
          sender_user_id: meId,
          body_enc: sealText(`🎁 ${gift.name} ${gift.art}${text ? `\n${text}` : ''}`, messageContext(conversationId)),
          client_message_id: clientMessageId ?? null,
          safety_flags: flags,
          kind: 'text',
          // As it was when sent: changing or retiring a gift later leaves the ones in chats alone.
          gif: { gift: { id: gift.gift_id.toString(), name: gift.name, art: gift.art, tone: gift.tone } },
        },
      });
      await tx.tbl_gift_sent.create({ data: { gift_id: gift.gift_id, sender_user_id: meId, message_id: created.message_id, cost: gift.cost } });
      await tx.tbl_conversation.update({ where: { conversation_id: conversationId }, data: { last_message_at: created.created_date } });
      return tx.tbl_message.findUnique({ where: { message_id: created.message_id }, include: chat.messageInclude });
    });
  } catch (err) {
    if (clientMessageId && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return answer(await chat.findByClientId(meId, clientMessageId), true);
    throw err;
  }
  await chat.deliverNewMessage({ msg, meId, conv, other, receipts, flags });
  return answer(msg, false);
}
