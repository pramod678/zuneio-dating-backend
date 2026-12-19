import { prisma } from '../../common/prisma.js';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { consume } from '../../common/rateLimit.js';
import { ageFromDob } from '../profiles/profile.helpers.js';
import { photoUrl } from '../profiles/profile.serializer.js';
import { ACTIVITY_LABEL, dateView, REMINDER_LEAD_MINUTES } from '../chat/chat.dates.js';
import { participantView } from '../chat/chat.service.js';
import { filterFor } from '../chat/messageFilter.js';
import { notify } from '../notifications/notifications.service.js';
import { careOf, changed, deepLinkOf, line, noteSignals, open, pairToAddTo, seal, tell } from './pair.common.js';

/**
 * The calendar two matches share: the dates they agreed in the chat (tbl_date_plan, changed only from the chat
 * card) and anything else they add. Both see everything; only the member who added an event can change it.
 */
const DAY = 86_400_000;
export const MAX_DAYS_AHEAD = 365;
/** One request covers at most this much, so a month view never reads years. */
export const MAX_RANGE_DAYS = 100;
const ROWS_MAX = 500;
export const TITLE_MAX = 80;
export const PLACE_MAX = 120;

const detailsOf = (row) => open(row.conversation_id, 'event', row.details_enc) ?? {};

export function eventView(row, meId, filter) {
  const { title = null, place = null } = detailsOf(row);
  const mine = row.created_by === meId;
  return { kind: 'event', id: row.event_id.toString(), title, place, startsAt: row.starts_at, mine, status: 'planned', messageId: null, ...careOf([title, place].filter(Boolean).join('\n'), mine, filter) };
}

function planView(plan, meId, filter) {
  const { planId, activity, place, startsAt, status } = dateView(plan, plan.message.conversation_id);
  const mine = plan.message.sender_user_id === meId;
  return { kind: 'date', id: planId, title: ACTIVITY_LABEL[activity] ?? 'Date', place, startsAt, mine, status, messageId: plan.message_id.toString(), ...careOf(place, mine, filter) };
}

const bySoonest = (a, b) => a.startsAt - b.startsAt || a.id.localeCompare(b.id);
const shownMessage = (meId) => ({ is_deleted: false, unsent_at: null, NOT: { hidden_for_user_ids: { has: meId } } });

/** Everything between two moments, soonest first. Dates still waiting for an answer are included, marked `proposed`. */
export async function calendar(user, conversationId, { from, to }) {
  const meId = user.user_id;
  if (to <= from) throw badRequest('VALIDATION_FAILED', 'The end must be after the start');
  if (to - from > MAX_RANGE_DAYS * DAY) throw badRequest('VALIDATION_FAILED', `Ask for at most ${MAX_RANGE_DAYS} days at a time`);
  await participantView(meId, conversationId);
  const range = { gte: from, lt: to };
  const [events, plans, filter] = await Promise.all([
    prisma.tbl_shared_event.findMany({ where: { conversation_id: conversationId, starts_at: range }, orderBy: { starts_at: 'asc' }, take: ROWS_MAX }),
    prisma.tbl_date_plan.findMany({ where: { status: { in: ['accepted', 'proposed'] }, starts_at: range, message: { conversation_id: conversationId, ...shownMessage(meId) } }, include: { message: true }, orderBy: { starts_at: 'asc' }, take: ROWS_MAX }),
    filterFor(meId),
  ]);
  return { from, to, items: [...events.map((e) => eventView(e, meId, filter)), ...plans.map((p) => planView(p, meId, filter))].sort(bySoonest) };
}

/** The next thing in this match's calendar, for the shared page. */
export async function nextUp(meId, conversationId, filter, now = new Date()) {
  const after = { gt: now };
  const [event, plan] = await Promise.all([
    prisma.tbl_shared_event.findFirst({ where: { conversation_id: conversationId, starts_at: after }, orderBy: { starts_at: 'asc' } }),
    prisma.tbl_date_plan.findFirst({ where: { status: 'accepted', starts_at: after, message: { conversation_id: conversationId, ...shownMessage(meId) } }, include: { message: true }, orderBy: { starts_at: 'asc' } }),
  ]);
  return [event && eventView(event, meId, filter), plan && planView(plan, meId, filter)].filter(Boolean).sort(bySoonest)[0] ?? null;
}

/** "My dates": what is coming up with every match, soonest first. */
export async function myCalendar(user, { limit }, now = new Date()) {
  const meId = user.user_id;
  const member = { profile: true, media: { where: { is_deleted: false, moderation_status: 'approved' }, orderBy: { display_order: 'asc' }, take: 1 } };
  const here = { is_deleted: false, banned_at: null };
  const withMatch = { conversation: { include: { match: { include: { user_low: { include: member }, user_high: { include: member } } } } } };
  const conversation = { is_open: true, match: { status: 'active', user_low: here, user_high: here, OR: [{ user_low_id: meId }, { user_high_id: meId }] } };
  // Something that began a little while ago is still "now".
  const starts_at = { gt: new Date(now.getTime() - 3 * 3_600_000) };
  const page = { orderBy: { starts_at: 'asc' }, take: limit };
  const [events, plans, filter] = await Promise.all([
    ifMigrated(() => prisma.tbl_shared_event.findMany({ where: { starts_at, conversation }, include: withMatch, ...page }), []),
    prisma.tbl_date_plan.findMany({ where: { status: 'accepted', starts_at, message: { ...shownMessage(meId), conversation } }, include: { message: { include: withMatch } }, ...page }),
    filterFor(meId),
  ]);
  const withWhom = ({ conversation_id, match }) => {
    const other = match.user_low_id === meId ? match.user_high : match.user_low;
    return {
      conversationId: conversation_id.toString(),
      user: { userId: other.user_id.toString(), displayName: other.profile?.display_name ?? 'Member', age: other.profile ? ageFromDob(other.profile.date_of_birth) : null, photoUrl: other.media[0] ? photoUrl(other.media[0]) : null },
    };
  };
  const items = [
    ...events.map((e) => ({ ...eventView(e, meId, filter), ...withWhom(e.conversation) })),
    ...plans.map((p) => ({ ...planView(p, meId, filter), ...withWhom(p.message.conversation) })),
  ].sort(bySoonest);
  return { items: items.slice(0, limit) };
}

function checkTime(startsAt, now) {
  if (startsAt.getTime() <= now.getTime()) throw badRequest('EVENT_IN_PAST', 'Pick a time later than now');
  if (startsAt.getTime() > now.getTime() + MAX_DAYS_AHEAD * DAY) throw badRequest('EVENT_TOO_FAR', 'Pick a time within the next year');
}

function detailsFrom(input) {
  const title = line(input.title);
  if (!title) throw badRequest('VALIDATION_FAILED', 'Give it a name');
  return { title, place: line(input.place) };
}

export async function addEvent(user, conversationId, input, now = new Date()) {
  const meId = user.user_id;
  const { conv, other, settings } = await pairToAddTo(user, conversationId, 'coupleCalendar');
  const details = detailsFrom(input);
  checkTime(input.startsAt, now);
  await consume(`pair:events:${meId}`, 60, 86_400, 'PAIR_LIMIT', 'You’ve added a lot today. Try again tomorrow.');
  const coming = await prisma.tbl_shared_event.count({ where: { conversation_id: conversationId, starts_at: { gt: now } } });
  if (coming >= settings['pair.items_max']) throw conflict('PAIR_FULL', `Your calendar can hold ${settings['pair.items_max']} things to come`);
  const row = await prisma.tbl_shared_event.create({ data: { conversation_id: conversationId, created_by: meId, details_enc: seal(conversationId, 'event', details), starts_at: input.startsAt } });
  await noteSignals(meId, conversationId, `event-${row.event_id}`, [details.title, details.place].filter(Boolean).join('\n'));
  changed(conversationId, [meId, other.user_id], 'calendar');
  await tell(conv, other.user_id, 'calendar', { title: 'New in your calendar', body: 'A match added something to the calendar you share.' }, 1);
  return eventView(row, meId, null);
}

async function eventHere(meId, conversationId, eventId) {
  const { other } = await participantView(meId, conversationId);
  const row = await prisma.tbl_shared_event.findFirst({ where: { event_id: eventId, conversation_id: conversationId } });
  if (!row) throw notFound();
  return { row, other };
}

/** Only the member who added it. A new time gets its own reminder. */
export async function changeEvent(user, conversationId, eventId, input, now = new Date()) {
  const meId = user.user_id;
  const { row, other } = await eventHere(meId, conversationId, eventId);
  if (row.created_by !== meId) throw forbidden('EVENT_NOT_YOURS', `${other.profile?.display_name ?? 'Your match'} added this, so only they can change it. You can remove it.`);
  const details = detailsFrom(input);
  const moved = input.startsAt.getTime() !== row.starts_at.getTime();
  if (moved) checkTime(input.startsAt, now);
  const saved = await prisma.tbl_shared_event.update({ where: { event_id: eventId }, data: { details_enc: seal(conversationId, 'event', details), starts_at: input.startsAt, ...(moved ? { reminder_sent_at: null } : {}) } });
  await noteSignals(meId, conversationId, `event-${eventId}`, [details.title, details.place].filter(Boolean).join('\n'));
  changed(conversationId, [meId, other.user_id], 'calendar');
  return eventView(saved, meId, null);
}

export async function removeEvent(user, conversationId, eventId) {
  const { other } = await eventHere(user.user_id, conversationId, eventId);
  await prisma.tbl_shared_event.deleteMany({ where: { event_id: eventId } });
  changed(conversationId, [user.user_id, other.user_id], 'calendar');
  return { removed: true };
}

/** Scheduled with the date reminders: both members hear about an event an hour before it. Claimed once, like a date. */
export async function eventsSweep(now = new Date()) {
  const due = await prisma.tbl_shared_event.findMany({
    where: { reminder_sent_at: null, starts_at: { gt: now, lte: new Date(now.getTime() + REMINDER_LEAD_MINUTES * 60_000) }, conversation: { is_open: true } },
    include: { conversation: { include: { match: true } } },
    take: 500,
  });
  let reminded = 0;
  for (const row of due) {
    const claimed = await prisma.tbl_shared_event.updateMany({ where: { event_id: row.event_id, reminder_sent_at: null }, data: { reminder_sent_at: now } });
    if (!claimed.count) continue;
    // Something added minutes before it starts needs no reminder.
    if (row.starts_at - row.created_date < REMINDER_LEAD_MINUTES * 60_000) continue;
    const { match, muted_user_ids: muted } = row.conversation;
    for (const userId of [match.user_low_id, match.user_high_id].filter((id) => !muted.includes(id))) {
      await notify(userId, { category: 'match', title: 'Coming up soon', body: 'Something in a calendar you share starts in about an hour.', deepLink: deepLinkOf(row.conversation_id) });
    }
    reminded++;
  }
  return { reminded };
}
