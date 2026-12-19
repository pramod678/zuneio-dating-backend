import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { audit } from '../../../common/audit.js';
import { conflict, notFound } from '../../../common/errors.js';
import { ifMigrated } from '../../../common/ifMigrated.js';
import { ok } from '../../../common/response.js';
import { idParam, parse } from '../../../common/validate.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { requireNewerCredits } from '../../billing/billing.service.js';
import { giftItemView, TONES } from '../../gifts/gifts.service.js';

/** The gift shop: what members can send and how much it is used. Totals only, never who sent what to whom. */
export const giftsAdminRouter = Router();
const canManage = requirePermission('billing.manage');
const DAYS = 30;

/** One picture: an emoji, which can be several characters joined together. */
const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
const art = z
  .string()
  .trim()
  .max(16)
  .refine((v) => [...segmenter.segment(v)].length === 1 && /\p{Extended_Pictographic}/u.test(v), 'use one emoji');
const fields = {
  name: z.string().trim().min(2).max(40).regex(/^[^\n\r]+$/),
  art,
  tone: z.enum(TONES),
  cost: z.number().int().min(0).max(1000),
  order: z.number().int().min(0).max(10_000),
};

const view = (g, used) => ({ ...giftItemView(g), order: g.display_order, active: g.is_activated, sent: used?._count._all ?? 0, creditsSpent: used?._sum.cost ?? 0 });

giftsAdminRouter.get('/gifts', canManage, async (req, res) => {
  const since = new Date(Date.now() - DAYS * 86_400_000);
  const items = await ifMigrated(() => prisma.tbl_gift_item.findMany({ orderBy: [{ display_order: 'asc' }, { cost: 'asc' }, { gift_id: 'asc' }] }), null);
  if (!items) return ok(res, { ready: false, days: DAYS, tones: TONES, items: [] });
  const used = await prisma.tbl_gift_sent.groupBy({ by: ['gift_id'], where: { created_date: { gte: since } }, _count: { _all: true }, _sum: { cost: true } });
  const by = new Map(used.map((u) => [u.gift_id, u]));
  ok(res, { ready: true, days: DAYS, tones: TONES, items: items.map((g) => view(g, by.get(g.gift_id))) });
});

giftsAdminRouter.post('/gifts', canManage, async (req, res) => {
  const b = parse(z.object({ ...fields, order: fields.order.default(0) }).strict(), req.body);
  await requireNewerCredits();
  const g = await prisma.tbl_gift_item.create({ data: { name: b.name, art: b.art, tone: b.tone, cost: b.cost, display_order: b.order, created_by: req.admin.admin_id } });
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'gift.created', objectType: 'gift', objectId: g.gift_id, metadata: { name: b.name, cost: b.cost }, req });
  ok(res, view(g), 201);
});

/** Changes apply to gifts sent from now on; the ones already in chats keep how they looked. */
giftsAdminRouter.patch('/gifts/:id', canManage, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const b = parse(z.object({ ...fields, active: z.boolean() }).partial().strict().refine((v) => Object.keys(v).length > 0, 'nothing to change'), req.body);
  const before = await ifMigrated(() => prisma.tbl_gift_item.findUnique({ where: { gift_id: id } }), null);
  if (!before) throw notFound();
  const g = await prisma.tbl_gift_item.update({ where: { gift_id: id }, data: { name: b.name, art: b.art, tone: b.tone, cost: b.cost, display_order: b.order, is_activated: b.active } });
  await audit({
    actorType: 'admin',
    actorId: req.admin.admin_id,
    action: 'gift.updated',
    objectType: 'gift',
    objectId: id,
    metadata: { from: { name: before.name, cost: before.cost, active: before.is_activated }, to: { name: g.name, cost: g.cost, active: g.is_activated } },
    req,
  });
  ok(res, view(g));
});

/** A shop to start from, so nobody has to think of ten gifts at once. They come switched off: prices are the owner's choice. */
const STARTERS = [
  { name: 'Wave', art: '👋', tone: 'sky', cost: 0 },
  { name: 'Chai', art: '☕', tone: 'amber', cost: 1 },
  { name: 'Rose', art: '🌹', tone: 'rose', cost: 1 },
  { name: 'Cupcake', art: '🧁', tone: 'rose', cost: 2 },
  { name: 'Sunflower', art: '🌻', tone: 'amber', cost: 2 },
  { name: 'Teddy bear', art: '🧸', tone: 'amber', cost: 3 },
  { name: 'Bouquet', art: '💐', tone: 'mint', cost: 5 },
  { name: 'Love letter', art: '💌', tone: 'violet', cost: 5 },
  { name: 'Shooting star', art: '🌠', tone: 'slate', cost: 10 },
];

giftsAdminRouter.post('/gifts/starter-set', canManage, async (req, res) => {
  await requireNewerCredits();
  const added = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_040}::int, 0)`;
    if (await tx.tbl_gift_item.count()) throw conflict('GIFTS_EXIST', 'There are gifts already. Add more one by one.');
    const { count } = await tx.tbl_gift_item.createMany({ data: STARTERS.map((g, i) => ({ ...g, display_order: (i + 1) * 10, is_activated: false, created_by: req.admin.admin_id })) });
    return count;
  });
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'gift.starter_set_added', objectType: 'gift', metadata: { added }, req });
  ok(res, { added }, 201);
});
