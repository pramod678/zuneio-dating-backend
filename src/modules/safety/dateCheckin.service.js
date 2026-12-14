import { prisma } from '../../common/prisma.js';
import { redis } from '../../common/redis.js';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { openText, sealText } from '../../common/crypto.js';
import { getSettings } from '../../common/settings.js';
import { logger } from '../../common/logger.js';
import { emailProvider, errorReporter } from '../../providers/index.js';
import { dateView } from '../chat/chat.dates.js';
import { notify } from '../notifications/notifications.service.js';
import { alertMail, allClearMail } from './safetyMail.js';
import { alertTarget, contactOf, contactView, memberName } from './trustedContact.js';

/**
 * "Check on me after this date." At the time the member picked we ask if they are safe. With no answer
 * within the grace period, or when they press "I need help", their trusted contact gets one email.
 *
 *   scheduled → asked → safe
 *                     → missed → (told) → safe
 *             any of these → help → (told) → safe
 *
 * Zuneio never calls the emergency services, and every screen and email says so.
 */
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const EARLIEST_AFTER_START = 30 * MINUTE;
export const LATEST_AFTER_START = 12 * HOUR;
/** A check-in can still be added this long after the date began. */
const LATE_START = 6 * HOUR;
const MAX_ALERT_ATTEMPTS = 8;
const KEEP_DAYS = 30;
/** Redis: when the sweep last finished, shown to staff (a server that sleeps can't keep these promises). */
export const SWEPT_KEY = 'checkins:swept';

const context = (userId) => `date-checkin:${userId}`;
const openDetails = (row) => JSON.parse(openText(row.details_enc, context(row.user_id)));

/** Off without an email sender: a check-in that can't tell anyone must not look as if it could. */
export const checkinsAvailable = (s) => s['safety.checkin_enabled'] === 1 && Boolean(emailProvider);

const view = (row) => {
  const { activity, startsAt, place } = openDetails(row);
  return {
    checkinId: row.checkin_id.toString(),
    planId: row.plan_id?.toString() ?? null,
    activity,
    place,
    startsAt,
    dueAt: row.due_at,
    status: row.status,
    contactTold: Boolean(row.alert_sent_at),
    calledOff: row.status === 'scheduled' && row.plan?.status === 'cancelled',
  };
};

export const checkinForExport = (row) => {
  const { activity, startsAt, place } = openDetails(row);
  return { activity, place, startsAt, checkInAt: row.due_at, status: row.status, answeredAt: row.answered_at, contactToldAt: row.alert_sent_at };
};

export async function checkinsFor(userId) {
  const s = await getSettings();
  const rows = await prisma.tbl_date_checkin.findMany({
    where: { user_id: userId, status: { in: ['scheduled', 'asked', 'help', 'missed'] }, due_at: { gt: new Date(Date.now() - 48 * HOUR) } },
    include: { plan: { select: { status: true } } },
    orderBy: { due_at: 'asc' },
    take: 20,
  });
  return {
    available: checkinsAvailable(s),
    graceMinutes: s['safety.checkin_grace_minutes'],
    contact: contactView(await contactOf(userId)),
    checkins: rows.map(view),
  };
}

export async function setCheckin(userId, planId, { dueAt, utcOffsetMinutes }) {
  if (!checkinsAvailable(await getSettings())) throw forbidden('CHECKIN_OFF', 'Date check-ins aren’t available at the moment');
  const plan = await prisma.tbl_date_plan.findFirst({
    where: { plan_id: planId, status: 'accepted', message: { conversation: { match: { OR: [{ user_low_id: userId }, { user_high_id: userId }] } } } },
    include: { message: { select: { conversation_id: true } } },
  });
  if (!plan) throw notFound();
  if (plan.activity === 'video') throw badRequest('CHECKIN_VIDEO', 'Check-ins are for dates in person');
  const now = Date.now();
  const starts = plan.starts_at.getTime();
  if (now > starts + LATE_START) throw badRequest('CHECKIN_TOO_LATE', 'This date is already over');
  if (dueAt.getTime() < Math.max(now + 5 * MINUTE, starts + EARLIEST_AFTER_START) || dueAt.getTime() > starts + LATEST_AFTER_START) {
    throw badRequest('CHECKIN_TIME', 'Pick a time between 30 minutes and 12 hours after the date starts');
  }
  const { place } = dateView(plan, plan.message.conversation_id);
  const data = {
    details_enc: sealText(JSON.stringify({ activity: plan.activity, startsAt: plan.starts_at, place, utcOffsetMinutes }), context(userId)),
    due_at: dueAt,
    status: 'scheduled',
    asked_at: null,
    answered_at: null,
    alert_sent_at: null,
    alert_attempts: 0,
  };
  const key = { user_id_plan_id: { user_id: userId, plan_id: planId } };
  const existing = await prisma.tbl_date_checkin.findUnique({ where: key });
  if (['asked', 'help', 'missed'].includes(existing?.status)) throw conflict('CHECKIN_WAITING', 'Tell us you’re safe first');
  return view(await prisma.tbl_date_checkin.upsert({ where: key, create: { user_id: userId, plan_id: planId, ...data }, update: data, include: { plan: { select: { status: true } } } }));
}

const mine = async (userId, checkinId) => {
  const row = await prisma.tbl_date_checkin.findFirst({ where: { checkin_id: checkinId, user_id: userId } });
  if (!row) throw notFound();
  return row;
};

/** Only before we ask. After that the way to stop it is to say "I'm safe". */
export async function cancelCheckin(userId, checkinId) {
  await mine(userId, checkinId);
  const r = await prisma.tbl_date_checkin.updateMany({ where: { checkin_id: checkinId, status: 'scheduled' }, data: { status: 'cancelled' } });
  if (!r.count) throw conflict('CHECKIN_ANSWER', 'Tell us you’re safe instead');
}

/** { status, contactTold }: contactTold says whether the contact's email really went out. */
export async function answerCheckin(userId, checkinId, answer) {
  const before = await mine(userId, checkinId);
  const from = answer === 'safe' ? ['scheduled', 'asked', 'help', 'missed'] : ['scheduled', 'asked', 'missed'];
  // Asking for help after a missed check-in is new information: the contact hears again.
  const data = answer === 'safe' ? { status: 'safe', answered_at: new Date() } : { status: 'help', answered_at: new Date(), alert_sent_at: null, alert_attempts: 0 };
  const r = await prisma.tbl_date_checkin.updateMany({ where: { checkin_id: checkinId, status: { in: from } }, data });
  if (!r.count) {
    const now = await mine(userId, checkinId);
    if (now.status !== answer) throw conflict('CHECKIN_OVER', 'This check-in is already finished');
    return { status: now.status, contactTold: Boolean(now.alert_sent_at) }; // a repeated tap
  }
  if (answer === 'help') return { status: 'help', contactTold: await sendAlert(checkinId) };
  if (!before.alert_sent_at) return { status: 'safe', contactTold: false };
  const target = await alertTarget(userId);
  if (!target) return { status: 'safe', contactTold: false };
  try {
    await emailProvider.send({ to: target.email, ...allClearMail({ member: await memberName(userId), contact: target.name, token: target.token }) });
    return { status: 'safe', contactTold: true };
  } catch (err) {
    errorReporter.capture(err, { kind: 'checkin_all_clear' });
    return { status: 'safe', contactTold: false };
  }
}

/** Emails the contact about a missed check-in or a call for help. True once it is sent; the sweep retries. */
async function sendAlert(checkinId) {
  const row = await prisma.tbl_date_checkin.findUnique({ where: { checkin_id: checkinId } });
  const target = row && emailProvider && (await alertTarget(row.user_id));
  if (!target) return false;
  // Counting the attempt first means two processes never send the same one.
  const claimed = await prisma.tbl_date_checkin.updateMany({
    where: { checkin_id: checkinId, status: { in: ['help', 'missed'] }, alert_sent_at: null, alert_attempts: row.alert_attempts },
    data: { alert_attempts: { increment: 1 } },
  });
  if (!claimed.count) return false;
  try {
    await emailProvider.send({ to: target.email, ...alertMail({ member: await memberName(row.user_id), contact: target.name, token: target.token, plan: openDetails(row), asked: row.status === 'help' }) });
  } catch (err) {
    errorReporter.capture(err, { kind: 'checkin_alert', attempt: row.alert_attempts + 1 });
    return false;
  }
  await prisma.tbl_date_checkin.update({ where: { checkin_id: checkinId }, data: { alert_sent_at: new Date() } });
  return true;
}

/**
 * The other member called the date off. Their word alone never cancels this member's check-in (they may
 * still be meeting); the member is told, so that a date that isn't happening doesn't alarm anyone.
 */
export async function planCalledOff(planId, byUserId) {
  await prisma.tbl_date_checkin.updateMany({ where: { plan_id: planId, user_id: byUserId, status: 'scheduled' }, data: { status: 'cancelled' } });
  const others = await prisma.tbl_date_checkin.findMany({ where: { plan_id: planId, status: 'scheduled' }, select: { user_id: true } });
  for (const o of others) {
    await notify(o.user_id, { category: 'safety', title: 'Your date was called off', body: 'Your check-in is still on. Cancel it if you aren’t meeting.', deepLink: 'zuneio://safety' });
  }
}

/** Scheduled every two minutes. Every step claims its rows, so overlapping runs never ask or alert twice. */
export async function checkinSweep(now = new Date()) {
  const s = await getSettings();
  const result = { asked: 0, missed: 0, alerted: 0 };

  const due = await prisma.tbl_date_checkin.findMany({ where: { status: 'scheduled', due_at: { lte: now } }, select: { checkin_id: true, user_id: true }, take: 500 });
  for (const c of due) {
    const claimed = await prisma.tbl_date_checkin.updateMany({ where: { checkin_id: c.checkin_id, status: 'scheduled' }, data: { status: 'asked', asked_at: now } });
    if (!claimed.count) continue;
    await notify(c.user_id, { category: 'safety', title: 'How did your date go?', body: 'Open Zuneio and tell us you’re safe.', deepLink: 'zuneio://safety' });
    result.asked++;
  }

  const late = new Date(now.getTime() - s['safety.checkin_grace_minutes'] * MINUTE);
  result.missed = (await prisma.tbl_date_checkin.updateMany({ where: { status: 'asked', asked_at: { lte: late } }, data: { status: 'missed' } })).count;

  const untold = await prisma.tbl_date_checkin.findMany({
    where: {
      status: { in: ['missed', 'help'] },
      alert_sent_at: null,
      alert_attempts: { lt: MAX_ALERT_ATTEMPTS },
      due_at: { gt: new Date(now.getTime() - 24 * HOUR) },
      user: { trusted_contact: { status: 'confirmed' } },
    },
    select: { checkin_id: true, user_id: true },
    take: 200,
  });
  for (const c of untold) {
    try {
      if (!(await sendAlert(c.checkin_id))) continue;
      result.alerted++;
      await notify(c.user_id, { category: 'safety', title: 'We’ve told your safety contact', body: 'Tell us you’re safe and we’ll let them know too.', deepLink: 'zuneio://safety' });
    } catch (err) {
      logger.error({ err }, 'check-in alert failed');
    }
  }

  const old = new Date(now.getTime() - KEEP_DAYS * 24 * HOUR);
  await prisma.tbl_date_checkin.deleteMany({ where: { due_at: { lt: old } } });
  // Someone who never answered, or said no, isn't kept on file.
  await prisma.tbl_trusted_contact.deleteMany({ where: { status: { in: ['pending', 'declined'] }, updated_date: { lt: old } } });
  await redis.set(SWEPT_KEY, String(now.getTime()));
  return result;
}
