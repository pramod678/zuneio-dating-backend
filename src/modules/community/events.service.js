import { prisma } from '../../common/prisma.js';
import { badRequest, conflict, notFound } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { logger } from '../../common/logger.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { enqueue } from '../../jobs/queue.js';
import { requireFeature } from '../billing/billing.service.js';
import { normalizeBody } from '../chat/chat.service.js';
import { isOffensive } from '../chat/messageFilter.js';
import { cityForCell } from '../growth/growth.service.js';
import { notify } from '../notifications/notifications.service.js';
import { isOn, requirePart } from './community.common.js';

/**
 * Meetups in public places, published by staff only. A member can suggest one; others see it once staff have
 * approved it, without who suggested it. Who is coming is never shown, only how many. An event run by somebody
 * else can have their own page for tickets: nothing is sold or paid through Zuneio.
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SUGGEST_AHEAD_DAYS = 2;
const SUGGEST_MAX_DAYS = 365;
/** Who went is deleted this long after an event, and a suggestion that came to nothing this long after its day. */
const KEEP_DAYS = 30;
const PER_PAGE_FEATURED = 5;

export const eventGone = () => notFound('EVENT_GONE', 'This event isn’t there any more');

/** Not over yet. Without an end it counts as running for three hours. */
const notOver = (now) => ({ OR: [{ ends_at: { gt: now } }, { ends_at: null, starts_at: { gt: new Date(now.getTime() - 3 * HOUR) } }] });
const featuredNow = (now) => ({ featured_from: { lte: now }, featured_until: { gt: now } });
/** Events with an organiser's own ticket page have their own switch. */
const allowed = (s) => (s['community.tickets_enabled'] === 1 ? {} : { ticket_url: null });

const withDetails = (userId) => ({
  city: { select: { city_id: true, name: true } },
  club: { select: { club_id: true, name: true, is_activated: true } },
  guests: { where: { user_id: userId }, select: { user_id: true } },
  _count: { select: { guests: true } },
});

function eventView(e, s, now = new Date()) {
  const featured = s['community.featured_enabled'] === 1 && e.featured_from && e.featured_until && e.featured_from <= now && e.featured_until > now;
  return {
    id: e.event_id.toString(),
    status: e.status,
    title: e.title,
    about: e.about,
    city: { id: e.city.city_id.toString(), name: e.city.name },
    place: e.place,
    startsAt: e.starts_at,
    endsAt: e.ends_at,
    started: e.starts_at <= now,
    club: e.club?.is_activated && isOn(s, 'clubs') ? { id: e.club.club_id.toString(), name: e.club.name } : null,
    organiser: e.organiser,
    ticketUrl: e.ticket_url,
    price: e.price_text,
    // Sponsored: somebody paid to be at the top, and members are told so.
    label: featured ? (e.is_sponsored ? 'Sponsored' : 'Featured') : null,
    going: e._count.guests,
    capacity: e.capacity,
    full: e.capacity !== null && e._count.guests >= e.capacity,
    imGoing: e.guests.length > 0,
  };
}

export async function myCity(userId) {
  const [cell, cities] = await Promise.all([prisma.tbl_user_location_cell.findUnique({ where: { user_id: userId } }), prisma.tbl_city_master.findMany({ where: { is_deleted: false } })]);
  return { cities, mine: cell ? await cityForCell(cell.geohash, cities) : null };
}

/** `city`: an id, 'all', or nothing for the member's own (all of them when Zuneio doesn't know it). */
export async function events(userId, { city, cursor, limit }, now = new Date()) {
  const s = await requirePart('events');
  const { cities, mine } = await myCity(userId);
  const open = { status: 'live', ...notOver(now), ...allowed(s) };
  const perCity = await ifMigrated(() => prisma.tbl_event.groupBy({ by: ['city_id'], where: open, _count: { _all: true } }), []);
  const count = new Map(perCity.map((c) => [c.city_id, c._count._all]));
  const chosen = city === 'all' ? null : city ? (cities.find((c) => c.city_id.toString() === city) ?? null) : mine;
  const where = { ...open, ...(chosen ? { city_id: chosen.city_id } : {}) };
  const featuredOn = s['community.featured_enabled'] === 1;
  const include = withDetails(userId);
  const order = [{ starts_at: 'asc' }, { event_id: 'asc' }];
  const [top, rows] = await ifMigrated(
    () =>
      Promise.all([
        featuredOn && !cursor ? prisma.tbl_event.findMany({ where: { ...where, ...featuredNow(now) }, include, orderBy: order, take: PER_PAGE_FEATURED }) : [],
        prisma.tbl_event.findMany({ where, include, orderBy: order, take: limit + 1, ...(cursor ? { cursor: { event_id: BigInt(cursor) }, skip: 1 } : {}) }),
      ]),
    [[], []],
  );
  const page = rows.slice(0, limit);
  return {
    cityId: chosen?.city_id.toString() ?? null,
    myCityId: mine?.city_id.toString() ?? null,
    cities: cities
      .filter((c) => count.has(c.city_id) || c.city_id === mine?.city_id)
      .map((c) => ({ id: c.city_id.toString(), name: c.name, events: count.get(c.city_id) ?? 0 }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    canSuggest: isOn(s, 'suggestions'),
    featured: top.map((e) => eventView(e, s, now)),
    items: page.map((e) => eventView(e, s, now)),
    nextCursor: rows.length > limit ? page[page.length - 1].event_id.toString() : null,
  };
}

/** Where a member can suggest one: every city staff have set up. */
export async function eventCities(userId) {
  const s = await requirePart('suggestions');
  const { cities, mine } = await myCity(userId);
  return { perMonth: s['community.suggestions_per_month'], myCityId: mine?.city_id.toString() ?? null, items: cities.map((c) => ({ id: c.city_id.toString(), name: c.name })).sort((a, b) => a.name.localeCompare(b.name)) };
}

/** A live one, or a called-off one that this member was going to. */
async function eventFor(userId, eventId, s) {
  const e = await prisma.tbl_event.findFirst({ where: { event_id: eventId, OR: [{ status: 'live', ...allowed(s) }, { status: { in: ['live', 'cancelled'] }, guests: { some: { user_id: userId } } }] }, include: withDetails(userId) });
  if (!e) throw eventGone();
  return e;
}

export async function eventDetail(userId, eventId) {
  const s = await requirePart('events');
  return eventView(await eventFor(userId, eventId, s), s);
}

const suggestionView = (e) => ({ id: e.event_id.toString(), title: e.title, place: e.place, city: e.city.name, startsAt: e.starts_at, status: e.status === 'suggested' ? 'waiting' : e.status === 'declined' ? 'declined' : 'approved', note: e.status === 'declined' ? e.review_note : null });

/** What I'm going to, soonest first, and what I suggested. */
export async function myEvents(userId, now = new Date()) {
  const s = await requirePart('events');
  const [going, suggested] = await Promise.all([
    ifMigrated(() => prisma.tbl_event.findMany({ where: { status: { in: ['live', 'cancelled'] }, guests: { some: { user_id: userId } }, ...notOver(now) }, include: withDetails(userId), orderBy: { starts_at: 'asc' }, take: 100 }), []),
    ifMigrated(() => prisma.tbl_event.findMany({ where: { suggested_by: userId }, include: { city: { select: { name: true } } }, orderBy: { event_id: 'desc' }, take: 50 }), []),
  ]);
  return { going: going.map((e) => eventView(e, s, now)), suggestions: suggested.map(suggestionView) };
}

/** One at a time for each event, so that it never has more people than places. */
export async function goToEvent(user, eventId, now = new Date()) {
  const s = await requirePart('events');
  const userId = user.user_id;
  const before = await eventFor(userId, eventId, s);
  if (before.status !== 'live') throw conflict('EVENT_CANCELLED', 'This event has been called off');
  if (!before.guests.length) {
    await requireFeature(userId, 'meetups');
    await prisma.$transaction(async (tx) => {
      const [e] = await tx.$queryRaw`SELECT status::text AS status, starts_at, capacity FROM tbl_event WHERE event_id = ${eventId} FOR UPDATE`;
      if (e?.status !== 'live') throw eventGone();
      if (e.starts_at <= now) throw conflict('EVENT_STARTED', 'This event has already started');
      if (e.capacity !== null && (await tx.tbl_event_guest.count({ where: { event_id: eventId } })) >= e.capacity) throw conflict('EVENT_FULL', 'All places are taken');
      // Somebody who joins when it is nearly time doesn't need a reminder.
      const soon = e.starts_at.getTime() - now.getTime() <= s['community.remind_hours'] * HOUR;
      await tx.tbl_event_guest.createMany({ data: [{ event_id: eventId, user_id: userId, reminded_at: soon ? now : null }], skipDuplicates: true });
    });
  }
  return eventView(await eventFor(userId, eventId, s), s);
}

/** Always possible, also while events are switched off. */
export async function leaveEvent(userId, eventId) {
  await prisma.tbl_event_guest.deleteMany({ where: { event_id: eventId, user_id: userId } });
  return { going: false };
}

const oneLine = (v) => normalizeBody(v).replace(/\s*\n\s*/g, ' ');

export async function suggestEvent(user, { title, about, cityId, place, startsAt, clubId }, now = new Date()) {
  const s = await requirePart('suggestions');
  const words = { title: oneLine(title), about: normalizeBody(about), place: oneLine(place) };
  if (words.title.length < 3 || words.about.length < 10 || words.place.length < 3) throw badRequest('VALIDATION_FAILED', 'Fill in a name, a few words about it, and the place');
  if (Object.values(words).some(isOffensive)) throw badRequest('CLUB_WORDS_NOT_ALLOWED', 'Please choose kinder words');
  const ahead = startsAt.getTime() - now.getTime();
  if (ahead < SUGGEST_AHEAD_DAYS * DAY) throw badRequest('EVENT_TOO_SOON', `Choose a day at least ${SUGGEST_AHEAD_DAYS} days from now, so that people can find it`);
  if (ahead > SUGGEST_MAX_DAYS * DAY) throw badRequest('VALIDATION_FAILED', 'Choose a day within a year');
  if (!(await prisma.tbl_city_master.count({ where: { city_id: cityId, is_deleted: false } }))) throw badRequest('VALIDATION_FAILED', 'Choose a city from the list');
  if (clubId && !(await prisma.tbl_club.count({ where: { club_id: clubId, is_activated: true, members: { some: { user_id: user.user_id } } } }))) throw badRequest('VALIDATION_FAILED', 'Choose one of your clubs');
  const max = s['community.suggestions_per_month'];
  await consume(`events:suggest:${user.user_id}`, max, 30 * 86_400, 'EVENT_SUGGEST_LIMIT', `You can suggest ${max} ${max === 1 ? 'event' : 'events'} a month`);
  const e = await prisma.tbl_event.create({ data: { status: 'suggested', ...words, city_id: cityId, club_id: clubId ?? null, starts_at: startsAt, suggested_by: user.user_id }, include: { city: { select: { name: true } } } });
  return suggestionView(e);
}

/** Before staff have looked at it, or after they said no. One that went up belongs to everybody. */
export async function withdrawSuggestion(userId, eventId) {
  const { count } = await prisma.tbl_event.deleteMany({ where: { event_id: eventId, suggested_by: userId, status: { in: ['suggested', 'declined'] } } });
  if (!count) throw eventGone();
  return { deleted: true };
}

// ─────────────────────────────────────────────── Telling people

const NEWS = {
  changed: { title: 'An event has changed', body: 'The time or place of an event you’re going to has changed.' },
  cancelled: { title: 'An event is called off', body: 'An event you were going to won’t take place.' },
};

/** Job: tells everybody who is going, in words that don't say which event on a lock screen. */
export async function tellGuests(eventId, what) {
  let last = 0n;
  for (;;) {
    const guests = await prisma.tbl_event_guest.findMany({ where: { event_id: eventId, user_id: { gt: last } }, orderBy: { user_id: 'asc' }, take: 200, select: { user_id: true } });
    if (!guests.length) return;
    for (const g of guests) await notify(g.user_id, { category: 'community', ...NEWS[what], deepLink: `zuneio://event/${eventId}`, replaceUnread: true });
    last = guests[guests.length - 1].user_id;
  }
}

/** Staff changed something that matters to people who are coming, or called it off. */
export const guestsShouldKnow = (eventId, what) => enqueue('events.tell', { eventId: eventId.toString(), what }, { detached: true });

/** Scheduled: one reminder, a few hours before. Each is claimed first, so it goes out once. */
export async function eventRemindersSweep(now = new Date()) {
  const s = await getSettings();
  if (!isOn(s, 'events')) return 0;
  const due = await prisma.tbl_event_guest.findMany({
    where: { reminded_at: null, event: { status: 'live', starts_at: { gt: now, lte: new Date(now.getTime() + s['community.remind_hours'] * HOUR) } } },
    select: { event_id: true, user_id: true },
    orderBy: [{ event_id: 'asc' }, { user_id: 'asc' }],
    take: 1000,
  });
  let sent = 0;
  for (const g of due) {
    const { count } = await prisma.tbl_event_guest.updateMany({ where: { ...g, reminded_at: null }, data: { reminded_at: now } });
    if (!count) continue;
    await notify(g.user_id, { category: 'community', title: 'Your event is coming up', body: 'An event you’re going to starts soon. Open it for the time and place.', deepLink: `zuneio://event/${g.event_id}` });
    sent += 1;
  }
  return sent;
}

/** Scheduled: who went to an event that is long over, and suggestions nobody took up. */
export async function oldEventsSweep(now = new Date()) {
  const before = new Date(now.getTime() - KEEP_DAYS * DAY);
  const guests = await prisma.tbl_event_guest.deleteMany({ where: { event: { starts_at: { lt: before }, OR: [{ ends_at: null }, { ends_at: { lt: before } }] } } });
  const ideas = await prisma.tbl_event.deleteMany({ where: { status: { in: ['suggested', 'declined'] }, suggested_by: { not: null }, starts_at: { lt: before } } });
  if (guests.count || ideas.count) logger.info({ guests: guests.count, suggestions: ideas.count }, 'old event data deleted');
  return guests.count + ideas.count;
}
