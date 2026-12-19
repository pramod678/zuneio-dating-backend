import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { audit } from '../../../common/audit.js';
import { badRequest, conflict, notFound } from '../../../common/errors.js';
import { ifMigrated, tableReady } from '../../../common/ifMigrated.js';
import { ok } from '../../../common/response.js';
import { getSettings } from '../../../common/settings.js';
import { httpsUrl, idParam, orNull, pageMeta, pageQuery, paginate, parse } from '../../../common/validate.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { storage } from '../../../providers/index.js';
import { guestsShouldKnow } from '../../community/events.service.js';
import { ICONS } from '../../masters/masters.service.js';
import { notify } from '../../notifications/notifications.service.js';

/**
 * Clubs, what members write in them, and events. Clubs belong to who manages master data, events to who manages
 * cities, and posts to moderators, who take one down with the same "remove content" decision as anywhere else.
 * Who is in a club or going to an event is never shown here either, only how many.
 */
export const communityAdminRouter = Router();
const clubsStaff = requirePermission('masters.manage');
const eventsStaff = requirePermission('growth.manage');
const moderators = requirePermission('moderation.view');

const log = (req, action, objectType, objectId, metadata) => audit({ actorType: 'admin', actorId: req.admin.admin_id, action, objectType, objectId, metadata, req });
const requireTables = async () => {
  if (!(await tableReady('tbl_event'))) throw conflict('NOT_MIGRATED', 'Run the database change on the server first (npm run db:deploy)');
};
const duplicateName = (err) => {
  if (err.code === 'P2002') throw conflict('CLUB_NAME_TAKEN', 'There is already a club with this name');
  throw err;
};

// ─────────────────────────────────────────────── Clubs

const iconKeys = new Set(ICONS.map((i) => i.key));
const text = (min, max) => z.string().trim().min(min).max(max);
const clubFields = {
  name: text(3, 40).regex(/^[^\n\r]+$/),
  about: text(10, 500),
  rules: z.union([text(1, 1000), z.null()]),
  icon: z.union([z.string().refine((v) => iconKeys.has(v), 'choose an icon from the list'), z.null()]),
  interestId: z.union([idParam, z.null()]),
  order: z.number().int().min(0).max(10_000),
  active: z.boolean(),
};
const clubInclude = { interest: { select: { interest_id: true, name: true } }, _count: { select: { members: true, posts: { where: { status: 'live' } } } } };
const clubRow = (c) => ({
  id: c.club_id.toString(),
  name: c.name,
  about: c.about,
  rules: c.rules,
  icon: c.icon,
  interest: c.interest ? { id: c.interest.interest_id.toString(), name: c.interest.name } : null,
  order: c.display_order,
  active: c.is_activated,
  members: c._count.members,
  posts: c._count.posts,
});

async function clubData(b) {
  if (b.interestId && !(await prisma.tbl_interest_master.count({ where: { interest_id: b.interestId, is_deleted: false } }))) throw badRequest('VALIDATION_FAILED', 'Choose an interest from the list');
  return { name: b.name, about: b.about, rules: b.rules, icon: b.icon, interest_id: b.interestId, display_order: b.order, is_activated: b.active };
}

communityAdminRouter.get('/community/clubs', clubsStaff, async (req, res) => {
  const [rows, interests, s] = await Promise.all([
    ifMigrated(() => prisma.tbl_club.findMany({ include: clubInclude, orderBy: [{ display_order: 'asc' }, { name: 'asc' }] }), null),
    prisma.tbl_interest_master.findMany({ where: { is_activated: true, is_deleted: false }, select: { interest_id: true, name: true }, orderBy: { name: 'asc' } }),
    getSettings(),
  ]);
  ok(res, {
    ready: rows !== null,
    enabled: s['community.clubs_enabled'] === 1,
    postsEnabled: s['community.feed_enabled'] === 1,
    interests: interests.map((i) => ({ id: i.interest_id.toString(), name: i.name })),
    icons: ICONS,
    items: (rows ?? []).map(clubRow),
  });
});

communityAdminRouter.post('/community/clubs', clubsStaff, async (req, res) => {
  const b = parse(z.object({ ...clubFields, rules: clubFields.rules.default(null), icon: clubFields.icon.default(null), interestId: clubFields.interestId.default(null), order: clubFields.order.default(0), active: clubFields.active.default(false) }).strict(), req.body);
  await requireTables();
  const c = await prisma.tbl_club.create({ data: { ...(await clubData(b)), created_by: req.admin.admin_id }, include: clubInclude }).catch(duplicateName);
  await log(req, 'club.created', 'club', c.club_id, { name: c.name, active: c.is_activated });
  ok(res, clubRow(c), 201);
});

communityAdminRouter.patch('/community/clubs/:id', clubsStaff, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const b = parse(z.object(clubFields).partial().strict().refine((v) => Object.keys(v).length > 0, 'nothing to change'), req.body);
  const before = await ifMigrated(() => prisma.tbl_club.findUnique({ where: { club_id: id } }), null);
  if (!before) throw notFound();
  const c = await prisma.tbl_club.update({ where: { club_id: id }, data: { ...(await clubData(b)), updated_by: req.admin.admin_id }, include: clubInclude }).catch(duplicateName);
  await log(req, before.is_activated !== c.is_activated ? (c.is_activated ? 'club.opened' : 'club.closed') : 'club.updated', 'club', id, { from: { name: before.name, active: before.is_activated }, to: { name: c.name, active: c.is_activated } });
  ok(res, clubRow(c));
});

/** Only one nobody wrote in: anything else is switched off, which can be undone. */
communityAdminRouter.delete('/community/clubs/:id', clubsStaff, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const c = await ifMigrated(() => prisma.tbl_club.findUnique({ where: { club_id: id }, include: { _count: { select: { posts: true } } } }), null);
  if (!c) throw notFound();
  if (c._count.posts) throw conflict('CLUB_IN_USE', 'Members have written in this club. Switch it off instead.');
  await prisma.tbl_club.delete({ where: { club_id: id } });
  await log(req, 'club.deleted', 'club', id, { name: c.name });
  ok(res, { deleted: true });
});

// ─────────────────────────────────────────────── What members wrote

const writer = { select: { user_id: true, profile: { select: { display_name: true } } } };
const writerView = (u) => ({ userId: u.user_id.toString(), name: u.profile?.display_name ?? null });

const postsQuery = pageQuery.extend({ kind: z.enum(['posts', 'comments']).default('posts'), status: z.enum(['live', 'removed']).default('live'), clubId: idParam.optional() });

/** Newest first, so that somebody can look through a day's posts in one go. */
communityAdminRouter.get('/community/posts', moderators, async (req, res) => {
  const { kind, status, clubId, skip, limit } = parse(postsQuery, req.query);
  const [clubs, reasons] = await Promise.all([
    ifMigrated(() => prisma.tbl_club.findMany({ select: { club_id: true, name: true }, orderBy: { name: 'asc' } }), null),
    prisma.tbl_report_reason_master.findMany({ where: { is_activated: true, is_deleted: false }, select: { reason_code: true, label: true } }),
  ]);
  const shared = { ready: clubs !== null, clubs: (clubs ?? []).map((c) => ({ id: c.club_id.toString(), name: c.name })), reasons: reasons.map((r) => ({ code: r.reason_code, label: r.label })) };
  if (!clubs) return ok(res, { ...shared, ...pageMeta(skip, limit, 0), items: [] });
  if (kind === 'comments') {
    const { rows, meta } = await paginate(prisma.tbl_club_comment, {
      where: { status, ...(clubId ? { post: { club_id: clubId } } : {}) },
      include: { user: writer, post: { select: { body: true, club: { select: { name: true } } } } },
      orderBy: { comment_id: 'desc' },
      skip,
      limit,
    });
    return ok(res, { ...shared, ...meta, items: rows.map((c) => ({ id: c.comment_id.toString(), kind: 'comment', club: c.post.club.name, writer: writerView(c.user), body: c.body, under: c.post.body.slice(0, 120), photoUrl: null, at: c.created_date, removedAt: c.removed_at, comments: null, likes: null })) });
  }
  const { rows, meta } = await paginate(prisma.tbl_club_post, {
    where: { status, ...(clubId ? { club_id: clubId } : {}) },
    include: { user: writer, club: { select: { name: true } }, _count: { select: { likes: true, comments: { where: { status: 'live' } } } } },
    orderBy: { post_id: 'desc' },
    skip,
    limit,
  });
  ok(res, {
    ...shared,
    ...meta,
    items: rows.map((p) => ({ id: p.post_id.toString(), kind: 'post', club: p.club.name, writer: writerView(p.user), body: p.body, under: null, photoUrl: p.storage_key ? storage.createDownloadUrl(p.storage_key, 900) : null, at: p.created_date, removedAt: p.removed_at, comments: p._count.comments, likes: p._count.likes })),
  });
});

// ─────────────────────────────────────────────── Events

const eventFields = {
  title: text(3, 80).regex(/^[^\n\r]+$/),
  about: text(10, 2000),
  cityId: idParam,
  place: text(3, 200),
  startsAt: z.coerce.date(),
  endsAt: orNull(z.coerce.date()),
  clubId: orNull(idParam),
  capacity: orNull(z.number().int().min(2).max(100_000)),
  organiser: orNull(text(2, 80)),
  ticketUrl: orNull(httpsUrl),
  price: orNull(text(1, 60)),
  featuredFrom: orNull(z.coerce.date()),
  featuredUntil: orNull(z.coerce.date()),
  sponsored: z.boolean(),
  publish: z.boolean(),
};
const COLUMN = { title: 'title', about: 'about', cityId: 'city_id', place: 'place', startsAt: 'starts_at', endsAt: 'ends_at', clubId: 'club_id', capacity: 'capacity', organiser: 'organiser', ticketUrl: 'ticket_url', price: 'price_text', featuredFrom: 'featured_from', featuredUntil: 'featured_until', sponsored: 'is_sponsored' };
const eventInclude = { city: { select: { city_id: true, name: true } }, club: { select: { club_id: true, name: true } }, _count: { select: { guests: true } } };
const eventRow = (e) => ({
  id: e.event_id.toString(),
  status: e.status,
  title: e.title,
  about: e.about,
  city: { id: e.city.city_id.toString(), name: e.city.name },
  place: e.place,
  startsAt: e.starts_at,
  endsAt: e.ends_at,
  club: e.club ? { id: e.club.club_id.toString(), name: e.club.name } : null,
  capacity: e.capacity,
  going: e._count.guests,
  organiser: e.organiser,
  ticketUrl: e.ticket_url,
  price: e.price_text,
  featuredFrom: e.featured_from,
  featuredUntil: e.featured_until,
  sponsored: e.is_sponsored,
  // Staff may need to ask about it; members never see this.
  suggestedBy: e.suggested_by?.toString() ?? null,
  reviewNote: e.review_note,
});

/** The rules for the row as it will be, so a change to one field can't leave it half right. */
async function checkEvent(e, { now = new Date(), live }) {
  const bad = (message) => {
    throw badRequest('VALIDATION_FAILED', message);
  };
  if (!(await prisma.tbl_city_master.count({ where: { city_id: e.city_id, is_deleted: false } }))) bad('Choose a city from the list');
  if (e.club_id && !(await prisma.tbl_club.count({ where: { club_id: e.club_id } }))) bad('Choose a club from the list');
  if (live && e.starts_at <= now) bad('Choose a start in the future');
  if (e.ends_at && e.ends_at <= e.starts_at) bad('The end has to be after the start');
  if (e.ticket_url && !e.organiser) bad('Say who sells the tickets: fill in the organiser');
  if (Boolean(e.featured_from) !== Boolean(e.featured_until)) bad('Fill in both days for the top of the list, or neither');
  if (e.featured_from && e.featured_until <= e.featured_from) bad('The last day at the top has to be after the first');
}

const VIEWS = {
  suggested: () => ({ where: { status: 'suggested' }, orderBy: [{ created_date: 'asc' }, { event_id: 'asc' }] }),
  upcoming: (now) => ({ where: { status: { in: ['draft', 'live'] }, starts_at: { gt: now } }, orderBy: [{ starts_at: 'asc' }, { event_id: 'asc' }] }),
  past: (now) => ({ where: { OR: [{ status: { in: ['draft', 'live'] }, starts_at: { lte: now } }, { status: { in: ['cancelled', 'declined'] } }] }, orderBy: [{ starts_at: 'desc' }, { event_id: 'desc' }] }),
};

communityAdminRouter.get('/community/events', eventsStaff, async (req, res) => {
  const { view, skip, limit } = parse(pageQuery.extend({ view: z.enum(['suggested', 'upcoming', 'past']).default('upcoming') }), req.query);
  const [ready, s, cities, clubs] = await Promise.all([
    tableReady('tbl_event'),
    getSettings(),
    prisma.tbl_city_master.findMany({ where: { is_deleted: false }, select: { city_id: true, name: true }, orderBy: { name: 'asc' } }),
    ifMigrated(() => prisma.tbl_club.findMany({ select: { club_id: true, name: true }, orderBy: { name: 'asc' } }), []),
  ]);
  const shared = {
    ready,
    enabled: s['community.meetups_enabled'] === 1,
    ticketsEnabled: s['community.tickets_enabled'] === 1,
    featuredEnabled: s['community.featured_enabled'] === 1,
    cities: cities.map((c) => ({ id: c.city_id.toString(), name: c.name })),
    clubs: clubs.map((c) => ({ id: c.club_id.toString(), name: c.name })),
  };
  if (!ready) return ok(res, { ...shared, waiting: 0, ...pageMeta(skip, limit, 0), items: [] });
  const [waiting, { rows, meta }] = await Promise.all([prisma.tbl_event.count({ where: { status: 'suggested' } }), paginate(prisma.tbl_event, { ...VIEWS[view](new Date()), include: eventInclude, skip, limit })]);
  ok(res, { ...shared, waiting, ...meta, items: rows.map(eventRow) });
});

const columnsOf = (b) => Object.fromEntries(Object.entries(COLUMN).filter(([k]) => b[k] !== undefined).map(([k, column]) => [column, b[k]]));

communityAdminRouter.post('/community/events', eventsStaff, async (req, res) => {
  const { title, about, cityId, place, startsAt, ...rest } = eventFields;
  const b = parse(z.object({ title, about, cityId, place, startsAt, ...Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, v.optional()])) }).strict(), req.body);
  await requireTables();
  const data = { ...columnsOf(b), status: b.publish ? 'live' : 'draft', ...(b.publish ? { published_at: new Date() } : {}), created_by: req.admin.admin_id };
  await checkEvent(data, { live: b.publish });
  const e = await prisma.tbl_event.create({ data, include: eventInclude });
  await log(req, b.publish ? 'event.published' : 'event.drafted', 'event', e.event_id, { title: e.title, startsAt: e.starts_at });
  ok(res, eventRow(e), 201);
});

const suggesterNews = (e, body) => e.suggested_by && notify(e.suggested_by, { category: 'community', title: 'About your event idea', body, deepLink: 'zuneio://events/mine', replaceUnread: true });

/** Saves changes; `publish: true` puts a draft or a suggestion up. People who are coming hear about a new time or place. */
communityAdminRouter.patch('/community/events/:id', eventsStaff, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const b = parse(z.object(eventFields).partial().strict().refine((v) => Object.keys(v).length > 0, 'nothing to change'), req.body);
  const before = await ifMigrated(() => prisma.tbl_event.findUnique({ where: { event_id: id }, include: eventInclude }), null);
  if (!before) throw notFound();
  if (!['draft', 'suggested', 'live'].includes(before.status)) throw conflict('EVENT_CLOSED', 'This event is closed. Add a new one instead.');
  if (b.publish === false && before.status === 'live') throw conflict('EVENT_LIVE', 'Members can already see this event. Call it off instead.');
  const publishing = b.publish === true && before.status !== 'live';
  const changes = columnsOf(b);
  const after = { ...before, ...changes };
  const moved = before.status === 'live' && (after.starts_at.getTime() !== before.starts_at.getTime() || after.place !== before.place || after.city_id !== before.city_id);
  // Something else about an event that has begun can still be put right.
  await checkEvent(after, { live: publishing || (before.status === 'live' && after.starts_at.getTime() !== before.starts_at.getTime()) });
  if (after.capacity !== null && after.capacity < before._count.guests) throw conflict('EVENT_CAPACITY', `${before._count.guests} members are already coming, so there can’t be fewer places than that`);
  // The status is checked again, so that two people deciding at once can't undo each other.
  const { count } = await prisma.tbl_event.updateMany({ where: { event_id: id, status: before.status }, data: { ...changes, updated_by: req.admin.admin_id, ...(publishing ? { status: 'live', published_at: new Date(), review_note: null } : {}) } });
  if (!count) throw conflict('EVENT_CHANGED', 'Somebody else has just changed this event. Open it again.');
  // Reminders follow the new time.
  if (moved) await prisma.tbl_event_guest.updateMany({ where: { event_id: id }, data: { reminded_at: null } });
  const e = await prisma.tbl_event.findUnique({ where: { event_id: id }, include: eventInclude });
  await log(req, publishing ? 'event.published' : 'event.updated', 'event', id, { title: e.title, startsAt: e.starts_at, fields: Object.keys(b).filter((k) => k !== 'publish') });
  if (publishing && before.status === 'suggested') await suggesterNews(e, 'Your idea is now an event that everybody can see.');
  if (moved && e._count.guests) await guestsShouldKnow(id, 'changed');
  ok(res, eventRow(e));
});

/** No to a suggestion. The member reads why under their suggestions. */
communityAdminRouter.post('/community/events/:id/decline', eventsStaff, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const { note } = parse(z.object({ note: text(3, 300) }).strict(), req.body);
  const { count } = await ifMigrated(() => prisma.tbl_event.updateMany({ where: { event_id: id, status: 'suggested' }, data: { status: 'declined', review_note: note, updated_by: req.admin.admin_id } }), { count: 0 });
  if (!count) throw notFound();
  const e = await prisma.tbl_event.findUnique({ where: { event_id: id }, include: eventInclude });
  await log(req, 'event.declined', 'event', id, { title: e.title, note });
  await suggesterNews(e, 'We can’t put this one on. Open your suggestions to see why.');
  ok(res, eventRow(e));
});

/** Calls a live event off and tells everybody who was coming; deletes a draft, which nobody has seen. */
communityAdminRouter.post('/community/events/:id/cancel', eventsStaff, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const before = await ifMigrated(() => prisma.tbl_event.findUnique({ where: { event_id: id }, include: eventInclude }), null);
  if (!before || !['draft', 'live'].includes(before.status)) throw notFound();
  if (before.status === 'draft' && !before.suggested_by) {
    await prisma.tbl_event.deleteMany({ where: { event_id: id, status: 'draft' } });
    await log(req, 'event.draft_deleted', 'event', id, { title: before.title });
    return ok(res, { deleted: true });
  }
  const { count } = await prisma.tbl_event.updateMany({ where: { event_id: id, status: before.status }, data: { status: 'cancelled', cancelled_at: new Date(), updated_by: req.admin.admin_id } });
  if (!count) throw conflict('EVENT_CHANGED', 'Somebody else has just changed this event. Open it again.');
  await log(req, 'event.cancelled', 'event', id, { title: before.title, going: before._count.guests });
  if (before._count.guests && before.starts_at > new Date()) await guestsShouldKnow(id, 'cancelled');
  ok(res, { cancelled: true, told: before.starts_at > new Date() ? before._count.guests : 0 });
});
