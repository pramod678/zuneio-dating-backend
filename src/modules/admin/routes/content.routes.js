import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { idParam, pageQuery, paginate, parse } from '../../../common/validate.js';
import { conflict, notFound } from '../../../common/errors.js';
import { audit } from '../../../common/audit.js';
import { requirePermission } from '../../../middleware/adminAuth.js';

/** Feature flags (served to apps by GET /config) and help-centre articles (GET /help/articles). */
export const contentRouter = Router();
const log = (req, action, objectType, objectId, metadata) => audit({ actorType: 'admin', actorId: req.admin.admin_id, action, objectType, objectId, metadata, req });

// ── Feature flags

const flagView = (f) => ({ key: f.flag_key, enabled: f.enabled, rolloutPercentage: f.rollout_percentage, description: f.description, updatedAt: f.updated_date });
const flagGuard = requirePermission('config.manage');
const flagKey = z.string().trim().min(2).max(64).regex(/^[a-z0-9_.]+$/, 'Lower-case letters, digits, dots and underscores');

contentRouter.get('/feature-flags', flagGuard, async (req, res) => {
  const { skip, limit, q } = parse(pageQuery.extend({ q: z.string().trim().max(64).optional() }), req.query);
  const { rows, meta } = await paginate(prisma.tbl_feature_flag, {
    where: q ? { OR: [{ flag_key: { contains: q, mode: 'insensitive' } }, { description: { contains: q, mode: 'insensitive' } }] } : {},
    orderBy: { flag_key: 'asc' },
    skip,
    limit,
  });
  ok(res, { ...meta, items: rows.map(flagView) });
});

contentRouter.post('/feature-flags', flagGuard, async (req, res) => {
  const b = parse(z.object({ key: flagKey, enabled: z.boolean().default(false), rolloutPercentage: z.number().int().min(0).max(100).default(100), description: z.string().trim().max(300).optional() }), req.body);
  if (await prisma.tbl_feature_flag.findUnique({ where: { flag_key: b.key } })) throw conflict('FLAG_EXISTS', 'A flag with this key already exists');
  const f = await prisma.tbl_feature_flag.create({ data: { flag_key: b.key, enabled: b.enabled, rollout_percentage: b.rolloutPercentage, description: b.description ?? null, updated_by: req.admin.admin_id } });
  await log(req, 'config.flag_created', 'feature_flag', b.key, { enabled: b.enabled, rolloutPercentage: b.rolloutPercentage });
  ok(res, flagView(f), 201);
});

contentRouter.patch('/feature-flags/:key', flagGuard, async (req, res) => {
  const key = parse(flagKey, req.params.key);
  const b = parse(z.object({ enabled: z.boolean().optional(), rolloutPercentage: z.number().int().min(0).max(100).optional(), description: z.string().trim().max(300).nullable().optional() }), req.body);
  const before = await prisma.tbl_feature_flag.findUnique({ where: { flag_key: key } });
  if (!before) throw notFound('FLAG_NOT_FOUND', 'No such flag');
  const f = await prisma.tbl_feature_flag.update({
    where: { flag_key: key },
    data: { ...(b.enabled !== undefined && { enabled: b.enabled }), ...(b.rolloutPercentage !== undefined && { rollout_percentage: b.rolloutPercentage }), ...(b.description !== undefined && { description: b.description }), updated_by: req.admin.admin_id },
  });
  await log(req, 'config.flag_updated', 'feature_flag', key, { before: flagView(before), after: flagView(f) });
  ok(res, flagView(f));
});

contentRouter.delete('/feature-flags/:key', flagGuard, async (req, res) => {
  const key = parse(flagKey, req.params.key);
  const { count } = await prisma.tbl_feature_flag.deleteMany({ where: { flag_key: key } });
  if (!count) throw notFound('FLAG_NOT_FOUND', 'No such flag');
  await log(req, 'config.flag_deleted', 'feature_flag', key);
  ok(res, { deleted: true });
});

// ── Help articles

const articleView = (a) => ({ id: a.article_id.toString(), title: a.title, category: a.category, body: a.body, order: a.display_order, active: a.is_activated, updatedAt: a.updated_date });
const helpGuard = requirePermission('masters.manage');
const articleBody = z.object({
  title: z.string().trim().min(3).max(200),
  category: z.string().trim().min(2).max(60),
  body: z.string().trim().min(10).max(20_000),
  order: z.number().int().min(0).max(10_000).default(0),
  active: z.boolean().default(true),
});

contentRouter.get('/help-articles', helpGuard, async (req, res) => {
  const { skip, limit, q } = parse(pageQuery.extend({ q: z.string().trim().max(100).optional() }), req.query);
  const where = {
    is_deleted: false,
    ...(q && { OR: [{ title: { contains: q, mode: 'insensitive' } }, { category: { contains: q, mode: 'insensitive' } }, { body: { contains: q, mode: 'insensitive' } }] }),
  };
  const [{ rows, meta }, categories] = await Promise.all([
    paginate(prisma.tbl_help_article, { where, orderBy: [{ category: 'asc' }, { display_order: 'asc' }, { article_id: 'asc' }], skip, limit }),
    prisma.tbl_help_article.findMany({ where: { is_deleted: false }, distinct: ['category'], select: { category: true }, orderBy: { category: 'asc' } }),
  ]);
  // categories feeds the editor's suggestions, across all pages.
  ok(res, { ...meta, items: rows.map(articleView), categories: categories.map((c) => c.category) });
});

async function titleFree(title, exceptId) {
  const dup = await prisma.tbl_help_article.findUnique({ where: { title } });
  if (dup && dup.article_id !== exceptId) {
    if (!dup.is_deleted) throw conflict('ARTICLE_EXISTS', 'An article with this title already exists');
    // Free the title held by a removed article.
    await prisma.tbl_help_article.update({ where: { article_id: dup.article_id }, data: { title: `${dup.title} (removed ${dup.article_id})` } });
  }
}

contentRouter.post('/help-articles', helpGuard, async (req, res) => {
  const b = parse(articleBody, req.body);
  await titleFree(b.title);
  const a = await prisma.tbl_help_article.create({ data: { title: b.title, category: b.category, body: b.body, display_order: b.order, is_activated: b.active, created_by: req.admin.admin_id } });
  await log(req, 'help.article_created', 'help_article', a.article_id, { title: b.title });
  ok(res, articleView(a), 201);
});

contentRouter.patch('/help-articles/:id', helpGuard, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const b = parse(articleBody.partial(), req.body);
  const before = await prisma.tbl_help_article.findFirst({ where: { article_id: id, is_deleted: false } });
  if (!before) throw notFound('ARTICLE_NOT_FOUND', 'No such article');
  if (b.title && b.title !== before.title) await titleFree(b.title, id);
  const a = await prisma.tbl_help_article.update({
    where: { article_id: id },
    data: {
      ...(b.title !== undefined && { title: b.title }),
      ...(b.category !== undefined && { category: b.category }),
      ...(b.body !== undefined && { body: b.body }),
      ...(b.order !== undefined && { display_order: b.order }),
      ...(b.active !== undefined && { is_activated: b.active }),
      updated_by: req.admin.admin_id,
    },
  });
  await log(req, 'help.article_updated', 'help_article', id, { fields: Object.keys(b) });
  ok(res, articleView(a));
});

contentRouter.delete('/help-articles/:id', helpGuard, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const { count } = await prisma.tbl_help_article.updateMany({ where: { article_id: id, is_deleted: false }, data: { is_deleted: true, is_activated: false, updated_by: req.admin.admin_id } });
  if (!count) throw notFound('ARTICLE_NOT_FOUND', 'No such article');
  await log(req, 'help.article_deleted', 'help_article', id);
  ok(res, { deleted: true });
});
