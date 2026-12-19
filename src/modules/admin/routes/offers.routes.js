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
import { ICONS } from '../../masters/masters.service.js';
import { OFFER_KINDS } from '../../offers/offers.routes.js';

/** What partners offer members. Contracts and invoices are kept elsewhere: this is only what members see. */
export const offersAdminRouter = Router();
const staff = requirePermission('growth.manage');

const iconKeys = new Set(ICONS.map((i) => i.key));
const text = (min, max) => z.string().trim().min(min).max(max);
const oneLine = (min, max) => text(min, max).regex(/^[^\n\r]+$/, 'use one line');
const required = { kind: z.enum(OFFER_KINDS), partner: oneLine(2, 60), title: oneLine(3, 80), about: text(10, 1000), startsAt: z.coerce.date(), endsAt: z.coerce.date() };
const optional = {
  icon: orNull(z.string().refine((v) => iconKeys.has(v), 'choose an icon from the list')),
  terms: orNull(text(1, 2000)),
  cityId: orNull(idParam),
  code: orNull(oneLine(2, 40)),
  url: orNull(httpsUrl),
  planOnly: z.boolean(),
  paid: z.boolean(),
  order: z.number().int().min(0).max(10_000),
  published: z.boolean(),
};
const COLUMN = { kind: 'kind', partner: 'partner', title: 'title', about: 'about', startsAt: 'starts_at', endsAt: 'ends_at', icon: 'icon', terms: 'terms', cityId: 'city_id', code: 'code', url: 'url', planOnly: 'plan_only', paid: 'is_paid', order: 'display_order', published: 'is_published' };
const columnsOf = (b) => Object.fromEntries(Object.entries(b).map(([k, v]) => [COLUMN[k], v]));

const include = { city: { select: { city_id: true, name: true } } };
const status = (o, now) => (!o.is_published ? 'draft' : o.ends_at <= now ? 'ended' : o.starts_at > now ? 'scheduled' : 'live');
const row = (o, now = new Date()) => ({
  id: o.offer_id.toString(),
  status: status(o, now),
  kind: o.kind,
  partner: o.partner,
  icon: o.icon,
  title: o.title,
  about: o.about,
  terms: o.terms,
  city: o.city ? { id: o.city.city_id.toString(), name: o.city.name } : null,
  code: o.code,
  url: o.url,
  startsAt: o.starts_at,
  endsAt: o.ends_at,
  planOnly: o.plan_only,
  paid: o.is_paid,
  order: o.display_order,
  published: o.is_published,
  opened: o.opened_count,
  used: o.used_count,
});

/** The rules for the row as it will be, so a change to one field can't leave it half right. */
async function check(o) {
  const bad = (message) => {
    throw badRequest('VALIDATION_FAILED', message);
  };
  if (o.city_id && !(await prisma.tbl_city_master.count({ where: { city_id: o.city_id, is_deleted: false } }))) bad('Choose a city from the list');
  if (o.ends_at <= o.starts_at) bad('The last day has to be after the first');
  if (!o.code && !o.url) bad('Add a code or the partner’s page, so that members can use it');
}

const log = (req, action, o) => audit({ actorType: 'admin', actorId: req.admin.admin_id, action, objectType: 'partner_offer', objectId: o.offer_id, metadata: { partner: o.partner, title: o.title, paid: o.is_paid }, req });

const VIEWS = {
  current: (now) => ({ where: { ends_at: { gt: now } }, orderBy: [{ is_published: 'desc' }, { display_order: 'asc' }, { ends_at: 'asc' }, { offer_id: 'asc' }] }),
  ended: (now) => ({ where: { ends_at: { lte: now } }, orderBy: [{ ends_at: 'desc' }, { offer_id: 'desc' }] }),
};

offersAdminRouter.get('/offers', staff, async (req, res) => {
  const { view, skip, limit } = parse(pageQuery.extend({ view: z.enum(['current', 'ended']).default('current') }), req.query);
  const now = new Date();
  const [ready, s, cities] = await Promise.all([tableReady('tbl_partner_offer'), getSettings(), prisma.tbl_city_master.findMany({ where: { is_deleted: false }, select: { city_id: true, name: true }, orderBy: { name: 'asc' } })]);
  const shared = { ready, enabled: s['offers.enabled'] === 1, cities: cities.map((c) => ({ id: c.city_id.toString(), name: c.name })), icons: ICONS };
  if (!ready) return ok(res, { ...shared, ...pageMeta(skip, limit, 0), items: [] });
  const { rows, meta } = await paginate(prisma.tbl_partner_offer, { ...VIEWS[view](now), include, skip, limit });
  ok(res, { ...shared, ...meta, items: rows.map((o) => row(o, now)) });
});

offersAdminRouter.post('/offers', staff, async (req, res) => {
  const b = parse(z.object({ ...required, ...Object.fromEntries(Object.entries(optional).map(([k, v]) => [k, v.optional()])) }).strict(), req.body);
  if (!(await tableReady('tbl_partner_offer'))) throw conflict('NOT_MIGRATED', 'Run the database change on the server first (npm run db:deploy)');
  const data = columnsOf(b);
  await check(data);
  const o = await prisma.tbl_partner_offer.create({ data: { ...data, created_by: req.admin.admin_id }, include });
  await log(req, o.is_published ? 'offer.published' : 'offer.drafted', o);
  ok(res, row(o), 201);
});

const find = (id) => ifMigrated(() => prisma.tbl_partner_offer.findUnique({ where: { offer_id: id } }), null);

offersAdminRouter.patch('/offers/:id', staff, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const b = parse(z.object({ ...required, ...optional }).partial().strict().refine((v) => Object.keys(v).length > 0, 'nothing to change'), req.body);
  const before = await find(id);
  if (!before) throw notFound();
  const data = columnsOf(b);
  await check({ ...before, ...data });
  const o = await prisma.tbl_partner_offer.update({ where: { offer_id: id }, data: { ...data, updated_by: req.admin.admin_id }, include });
  await log(req, before.is_published === o.is_published ? 'offer.updated' : o.is_published ? 'offer.published' : 'offer.withdrawn', o);
  ok(res, row(o));
});

/** Only one that no member has opened: anything else is withdrawn, so that what was promised stays on record. */
offersAdminRouter.delete('/offers/:id', staff, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const o = await find(id);
  if (!o) throw notFound();
  if (o.is_published || o.opened_count) throw conflict('OFFER_IN_USE', o.is_published ? 'Withdraw it first' : 'Members have seen this offer. It stays here as a record, and nobody else sees it.');
  await prisma.tbl_partner_offer.delete({ where: { offer_id: id } });
  await log(req, 'offer.deleted', o);
  ok(res, { deleted: true });
});
