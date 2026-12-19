import { Prisma } from '@prisma/client';
import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { openText, sealText } from '../../common/crypto.js';
import { badRequest, conflict, notFound } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { emitToUser } from '../../realtime/socket.js';
import { notify } from '../notifications/notifications.service.js';
import { isBlockedEitherWay } from '../discovery/discovery.service.js';
import { analyzeMessage } from './chat.safety.js';
import { messageContext } from './message.codec.js';

/**
 * "Plan a date": a member proposes an activity, a time and (optionally) a place as a card in the
 * chat. The other member accepts, declines or suggests another time (a new proposal that replaces
 * this one). Either member can call off an accepted plan; the proposer can withdraw a pending one.
 * Every change reaches both members' devices as `date:updated`.
 */
export const DATE_ACTIVITIES = ['coffee', 'drinks', 'dinner', 'walk', 'activity', 'video'];

export const ACTIVITY_LABEL = {
  coffee: 'Coffee',
  drinks: 'Drinks',
  dinner: 'Dinner',
  walk: 'A walk',
  activity: 'Something fun',
  video: 'Video date',
};

/** How far ahead a date can be planned. */
const MAX_DAYS_AHEAD = 90;

const detailsContext = (conversationId) => `${messageContext(conversationId)}:date`;

function openDetails(plan, conversationId) {
  try {
    return JSON.parse(openText(plan.details_enc, detailsContext(conversationId)));
  } catch (err) {
    logger.error({ err, planId: plan.plan_id.toString() }, 'date plan details could not be decrypted');
    return {};
  }
}

/** The plan as both members' apps see it (who proposed it is the message's `mine`). */
export function dateView(plan, conversationId) {
  const { place = null, note = null } = openDetails(plan, conversationId);
  return {
    planId: plan.plan_id.toString(),
    activity: plan.activity,
    startsAt: plan.starts_at,
    place,
    note,
    status: plan.status,
    respondedAt: plan.responded_at,
  };
}

/** Inbox preview and reply quotes, e.g. "📅 Date idea: Coffee". */
export function dateSnippet(plan) {
  const label = plan ? ACTIVITY_LABEL[plan.activity] ?? 'Date' : 'Date';
  if (plan?.status === 'accepted') return `📅 Date planned: ${label}`;
  return `📅 Date idea: ${label}`;
}

const clean = (s) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t || null;
};

/**
 * Sends a date proposal as a chat message. `replacesPlanId` answers the other member's pending
 * proposal with a different time or place ("Suggest another time"). Retries with the same
 * clientMessageId return the original, like any message.
 */
export async function proposeDate(user, conversationId, input, svc) {
  const meId = user.user_id;
  const { activity, startsAt, clientMessageId, replacesPlanId } = input;
  const place = clean(input.place);
  const note = clean(input.note);
  const now = Date.now();
  if (startsAt.getTime() < now + 5 * 60_000) throw badRequest('DATE_IN_PAST', 'Pick a time later than now');
  if (startsAt.getTime() > now + MAX_DAYS_AHEAD * 86_400_000) throw badRequest('DATE_TOO_FAR', `Pick a time within the next ${MAX_DAYS_AHEAD} days`);

  const { conv, me, other } = await svc.participantView(meId, conversationId);
  const receipts = await svc.receiptsFor(meId, me, other);
  if (clientMessageId) {
    const prior = await svc.findByClientId(meId, clientMessageId);
    if (prior?.conversation_id === conversationId) return { message: svc.messageView(prior, meId, receipts), duplicate: true };
    if (prior) throw badRequest('MSG_CLIENT_ID_REUSED', 'This message ID was already used');
  }
  if (await isBlockedEitherWay(meId, other.user_id)) throw notFound();
  await svc.enforceSendLimits(user, conversationId, await getSettings());

  let replaced = null;
  if (replacesPlanId) {
    replaced = await prisma.tbl_date_plan.findFirst({ where: { plan_id: replacesPlanId, message: { conversation_id: conversationId, is_deleted: false, unsent_at: null } }, include: { message: true } });
    if (!replaced) throw notFound();
    if (replaced.message.sender_user_id === meId) throw badRequest('DATE_NOT_YOURS', 'You can change your own plan by calling it off and sending a new one');
    if (replaced.status !== 'proposed') throw conflict('DATE_ALREADY_ANSWERED', 'This plan was already answered');
  }

  // Safety checks cover what is typed (a place or note can carry contact details or payment asks).
  const flags = analyzeMessage([place, note].filter(Boolean).join('\n'));
  let msg;
  try {
    msg = await prisma.$transaction(async (tx) => {
      const created = await tx.tbl_message.create({
        data: {
          conversation_id: conversationId,
          sender_user_id: meId,
          body_enc: sealText('', messageContext(conversationId)),
          client_message_id: clientMessageId ?? null,
          safety_flags: flags,
          kind: 'date',
        },
      });
      await tx.tbl_date_plan.create({
        data: {
          message_id: created.message_id,
          activity,
          starts_at: startsAt,
          details_enc: sealText(JSON.stringify({ place, note }), detailsContext(conversationId)),
        },
      });
      if (replaced) {
        const r = await tx.tbl_date_plan.updateMany({ where: { plan_id: replaced.plan_id, status: 'proposed' }, data: { status: 'countered', responded_at: new Date() } });
        if (!r.count) throw conflict('DATE_ALREADY_ANSWERED', 'This plan was already answered');
      }
      await tx.tbl_conversation.update({ where: { conversation_id: conversationId }, data: { last_message_at: created.created_date } });
      return tx.tbl_message.findUnique({ where: { message_id: created.message_id }, include: svc.messageInclude });
    });
  } catch (err) {
    if (clientMessageId && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return { message: svc.messageView(await svc.findByClientId(meId, clientMessageId), meId, receipts), duplicate: true };
    }
    throw err;
  }

  if (replaced) await announce(replaced.plan_id, conversationId, [meId, other.user_id]);
  await svc.deliverNewMessage({ msg, meId, conv, other, receipts, flags });
  return { message: svc.messageView(msg, meId, receipts), duplicate: false };
}

async function loadPlan(meId, conversationId, planId, svc) {
  const { other } = await svc.participantView(meId, conversationId);
  const plan = await prisma.tbl_date_plan.findFirst({
    where: { plan_id: planId, message: { conversation_id: conversationId, is_deleted: false, unsent_at: null } },
    include: { message: true },
  });
  if (!plan) throw notFound();
  return { plan, other, mine: plan.message.sender_user_id === meId };
}

async function announce(planId, conversationId, userIds) {
  const plan = await prisma.tbl_date_plan.findUnique({ where: { plan_id: planId } });
  const payload = { conversationId: conversationId.toString(), messageId: plan.message_id.toString(), date: dateView(plan, conversationId) };
  for (const id of userIds) emitToUser(id, 'date:updated', payload);
  return payload;
}

/** How long before an accepted date both members get a reminder. */
export const REMINDER_LEAD_MINUTES = 60;

/**
 * Scheduled (worker.js, every 5 minutes): reminds both members of an accepted date starting within
 * the hour. Each plan is claimed once (reminder_sent_at), so overlapping runs never send twice.
 */
export async function datesSweep(now = new Date()) {
  const due = await prisma.tbl_date_plan.findMany({
    where: {
      status: 'accepted',
      reminder_sent_at: null,
      starts_at: { gt: now, lte: new Date(now.getTime() + REMINDER_LEAD_MINUTES * 60_000) },
      message: { is_deleted: false, unsent_at: null, conversation: { is_open: true } },
    },
    include: { message: { include: { conversation: { include: { match: true } } } } },
    take: 500,
  });
  let sent = 0;
  for (const plan of due) {
    const claimed = await prisma.tbl_date_plan.updateMany({ where: { plan_id: plan.plan_id, reminder_sent_at: null }, data: { reminder_sent_at: now } });
    if (!claimed.count) continue;
    const { match } = plan.message.conversation;
    const conversationId = plan.message.conversation_id;
    for (const userId of [match.user_low_id, match.user_high_id]) {
      // Generic wording: no names or places on the lock screen (FR-NOTIF-03).
      await notify(userId, {
        category: 'match',
        title: 'Your date is coming up',
        body: 'It starts in about an hour. Have fun, and stay safe.',
        deepLink: `zuneio://chat/${conversationId}`,
      });
    }
    sent++;
  }
  return { reminded: sent };
}

/** The invited member says yes or no to a pending proposal. */
export async function respondToDate(meId, conversationId, planId, response, svc) {
  const { plan, other, mine } = await loadPlan(meId, conversationId, planId, svc);
  if (mine) throw badRequest('DATE_NOT_YOURS', 'Your match answers this plan');
  if (await isBlockedEitherWay(meId, other.user_id)) throw notFound();
  const status = response === 'accept' ? 'accepted' : 'declined';
  const r = await prisma.tbl_date_plan.updateMany({ where: { plan_id: plan.plan_id, status: 'proposed' }, data: { status, responded_at: new Date() } });
  if (!r.count) throw conflict('DATE_ALREADY_ANSWERED', 'This plan was already answered');
  const result = await announce(plan.plan_id, conversationId, [meId, other.user_id]);
  if (status === 'accepted') {
    // Generic wording: lock screens never show chat content (FR-NOTIF-03).
    await notify(other.user_id, { category: 'message', title: 'It’s a date!', body: 'Your match said yes to your date idea.', deepLink: `zuneio://chat/${conversationId}` });
  }
  return result;
}

/** The proposer withdraws a pending plan, or either member calls off an accepted one. */
export async function cancelDate(meId, conversationId, planId, svc) {
  const { plan, other, mine } = await loadPlan(meId, conversationId, planId, svc);
  const allowed = plan.status === 'accepted' || (plan.status === 'proposed' && mine);
  if (!allowed) throw conflict('DATE_NOT_CANCELLABLE', 'This plan can’t be called off');
  const r = await prisma.tbl_date_plan.updateMany({ where: { plan_id: plan.plan_id, status: plan.status }, data: { status: 'cancelled', responded_at: new Date() } });
  if (!r.count) throw conflict('DATE_ALREADY_ANSWERED', 'This plan changed. Pull to refresh.');
  return announce(plan.plan_id, conversationId, [meId, other.user_id]);
}
