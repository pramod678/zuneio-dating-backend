import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { openText, sealText } from '../../common/crypto.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { restrictionOf } from '../../middleware/auth.js';
import { requireFeature } from '../billing/billing.service.js';
import { isBlockedEitherWay } from '../discovery/discovery.service.js';
import { notify } from '../notifications/notifications.service.js';
import { normalizeBody, participantView, sendMessage } from './chat.service.js';
import { messageContext } from './message.codec.js';

/**
 * "Send later": a text written now and sent at a chosen time. The sweep hands it to sendMessage like any other
 * message, so blocks, limits, mass-messaging checks and scam warnings all apply at the moment it is sent, not
 * when it was written. Its client message ID is fixed, so a sweep that stops halfway can't send it twice.
 */
const MINUTE = 60_000;
const DAY = 86_400_000;
export const MIN_MINUTES = 5;
export const MAX_DAYS = 30;
/** Nobody wants "good morning" at noon: later than this and it isn't sent, and the sender is told. */
export const LATE_MINUTES = 120;
/** A few at a time per member, so several due together don't run into the sending limit. */
const PER_SENDER_RUN = 3;
const KEEP_DAYS = 30;

export const clientIdFor = (scheduledId) => `scheduled-${scheduledId}`;

function bodyOf(row) {
  try {
    return row.body_enc ? openText(row.body_enc, messageContext(row.conversation_id)) : null;
  } catch (err) {
    logger.error({ err, scheduledId: row.scheduled_id.toString() }, 'scheduled message could not be decrypted');
    return null;
  }
}

const view = (row) => ({
  scheduledId: row.scheduled_id.toString(),
  body: bodyOf(row),
  sendAt: row.send_at,
  status: row.status === 'failed' ? 'failed' : 'waiting',
  failReason: row.status === 'failed' ? row.fail_reason : null,
});

const mineHere = (meId, conversationId) => ({ sender_user_id: meId, conversation_id: conversationId });

/** Waiting messages in this chat, soonest first, and any that couldn't be sent. One being sent right now is left out: it is about to appear in the chat. */
export async function listScheduled(meId, conversationId) {
  await participantView(meId, conversationId);
  const s = await getSettings();
  const rows = await prisma.tbl_scheduled_message.findMany({ where: { ...mineHere(meId, conversationId), status: { in: ['waiting', 'failed'] } }, orderBy: [{ send_at: 'asc' }, { scheduled_id: 'asc' }], take: 100 });
  return { items: rows.map(view), max: s['messages.scheduled_max'], minMinutes: MIN_MINUTES, maxDays: MAX_DAYS };
}

export async function scheduleMessage(user, conversationId, { body, sendAt }, now = new Date()) {
  const meId = user.user_id;
  const s = await getSettings();
  if (s['messages.scheduled_enabled'] !== 1) throw forbidden('SCHEDULE_OFF', 'Sending later isn’t available at the moment');
  const { other } = await participantView(meId, conversationId);
  if (await isBlockedEitherWay(meId, other.user_id)) throw notFound();
  await requireFeature(meId, 'scheduledMessages', 'Sending a message later is included with our paid plans. Upgrade to use it.');

  const text = normalizeBody(body);
  if (!text) throw badRequest('MSG_EMPTY', 'Write a message first');
  if ([...text].length > s['messages.max_length']) throw badRequest('MSG_TOO_LONG', `Messages can be up to ${s['messages.max_length']} characters`);
  // A minute of slack for the time it takes to choose and for clocks that are slightly off.
  if (sendAt.getTime() < now.getTime() + (MIN_MINUTES - 1) * MINUTE) throw badRequest('SCHEDULE_TOO_SOON', `Choose a time at least ${MIN_MINUTES} minutes from now`);
  if (sendAt.getTime() > now.getTime() + MAX_DAYS * DAY + MINUTE) throw badRequest('SCHEDULE_TOO_FAR', `Choose a time within the next ${MAX_DAYS} days`);

  const row = await prisma.$transaction(async (tx) => {
    // One at a time per member, so two quick taps can't go past the limit.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_034}::int, ${Number(meId % 2147483647n)}::int)`;
    const waiting = await tx.tbl_scheduled_message.count({ where: { sender_user_id: meId, status: { in: ['waiting', 'sending'] } } });
    if (waiting >= s['messages.scheduled_max']) throw conflict('SCHEDULE_FULL', `You can have up to ${s['messages.scheduled_max']} messages waiting at once`);
    return tx.tbl_scheduled_message.create({ data: { conversation_id: conversationId, sender_user_id: meId, body_enc: sealText(text, messageContext(conversationId)), send_at: sendAt } });
  });
  return view(row);
}

/** Cancels a waiting message (or clears a failed one) and returns its text, so the app can put it back in the box. */
export async function cancelScheduled(meId, conversationId, scheduledId) {
  const row = await prisma.tbl_scheduled_message.findFirst({ where: { scheduled_id: scheduledId, ...mineHere(meId, conversationId) } });
  if (!row) throw notFound();
  const { count } = await prisma.tbl_scheduled_message.deleteMany({ where: { scheduled_id: scheduledId, status: { in: ['waiting', 'failed'] } } });
  if (!count) throw conflict('SCHEDULE_SENT', 'This message has already been sent');
  return { cancelled: true, body: bodyOf(row) };
}

async function fail(row, reason) {
  await prisma.tbl_scheduled_message.update({ where: { scheduled_id: row.scheduled_id }, data: { status: 'failed', fail_reason: reason } });
  // Generic, like every notice: lock screens never show who it was for or what it said.
  await notify(row.sender_user_id, { category: 'account', title: 'A message wasn’t sent', body: 'A message you scheduled couldn’t be sent. Open the chat to see it.', deepLink: `zuneio://chat/${row.conversation_id}` });
  return 'failed';
}

async function sendOne(row, now) {
  const set = (data) => prisma.tbl_scheduled_message.updateMany({ where: { scheduled_id: row.scheduled_id }, data });
  const drop = async () => {
    await prisma.tbl_scheduled_message.deleteMany({ where: { scheduled_id: row.scheduled_id } });
    return 'dropped';
  };
  const user = await prisma.tbl_user_master.findUnique({ where: { user_id: row.sender_user_id } });
  if (user.is_deleted) return drop();
  if (now.getTime() - row.send_at.getTime() > LATE_MINUTES * MINUTE) return fail(row, 'late');
  if (user.account_status !== 'active' || restrictionOf(user, now)) return fail(row, 'account');
  const text = bodyOf(row);
  if (!text) return fail(row, 'refused');
  try {
    await sendMessage(user, row.conversation_id, { body: text, clientMessageId: clientIdFor(row.scheduled_id) });
    await set({ status: 'sent', body_enc: '' });
    return 'sent';
  } catch (err) {
    // Unmatched, blocked or gone: say nothing, exactly as everywhere else.
    if (err instanceof AppError && err.status === 404) return drop();
    if (err instanceof AppError && (err.status < 429 || err.code === 'MSG_DUPLICATE_LIMIT')) return fail(row, 'refused');
    // Sending too fast, or a fault of ours: the next run tries again, until it is too late.
    if (!(err instanceof AppError)) logger.error({ err, scheduledId: row.scheduled_id.toString() }, 'scheduled message failed, will try again');
    await set({ status: 'waiting', claimed_at: null });
    return 'retry';
  }
}

/** Every minute: sends what is due. Safe from several processes, because each row is claimed first. */
export async function scheduledMessagesSweep(now = new Date()) {
  const result = { sent: 0, failed: 0, dropped: 0, retry: 0 };
  if ((await getSettings())['messages.scheduled_enabled'] !== 1) return result;
  // Claimed by a process that stopped: take it back. The fixed client message ID makes sending again safe.
  await prisma.tbl_scheduled_message.updateMany({ where: { status: 'sending', claimed_at: { lt: new Date(now.getTime() - 5 * MINUTE) } }, data: { status: 'waiting', claimed_at: null } });
  const due = await prisma.tbl_scheduled_message.findMany({ where: { status: 'waiting', send_at: { lte: now } }, orderBy: [{ send_at: 'asc' }, { scheduled_id: 'asc' }], take: 200 });
  const perSender = new Map();
  for (const row of due) {
    const n = perSender.get(row.sender_user_id) ?? 0;
    if (n >= PER_SENDER_RUN) continue;
    const claimed = await prisma.tbl_scheduled_message.updateMany({ where: { scheduled_id: row.scheduled_id, status: 'waiting' }, data: { status: 'sending', claimed_at: now } });
    if (!claimed.count) continue;
    perSender.set(row.sender_user_id, n + 1);
    result[await sendOne(row, now)]++;
  }
  await prisma.tbl_scheduled_message.deleteMany({ where: { status: { in: ['sent', 'failed'] }, updated_date: { lt: new Date(now.getTime() - KEEP_DAYS * DAY) } } });
  return result;
}

/** For the member's copy of their data: what is still waiting. Sent ones are in their messages. */
export const scheduledForExport = (rows) => rows.filter((r) => r.status !== 'sent').map((r) => ({ conversationId: r.conversation_id.toString(), text: bodyOf(r), sendAt: r.send_at, status: view(r).status }));
