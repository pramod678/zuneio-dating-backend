import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../common/prisma.js';
import { ok } from '../../common/response.js';
import { getSettings } from '../../common/settings.js';
import { idParam, parse } from '../../common/validate.js';
import * as support from './support.service.js';

/** Member side of support and grievances (FR-ACC-05/06), mounted under /support. */
export const supportRouter = Router();

const body = (s) => z.string().trim().min(2).max(s['support.message_max']);

supportRouter.get('/meta', (req, res) => ok(res, support.supportMeta()));

supportRouter.get('/tickets', async (req, res) => {
  ok(res, await support.listMemberTickets(req.user.user_id));
});

supportRouter.post('/tickets', async (req, res) => {
  const s = await getSettings();
  const b = parse(
    z.object({ category: z.enum(Object.keys(support.TICKET_CATEGORIES)), subject: z.string().trim().min(3).max(s['support.subject_max']), message: z.string().trim().min(10).max(s['support.message_max']) }).strict(),
    req.body,
  );
  ok(res, await support.createTicket(req.user, b, req), 201);
});

supportRouter.get('/tickets/:id', async (req, res) => {
  ok(res, await support.memberTicket(req.user.user_id, parse(idParam, req.params.id)));
});

supportRouter.post('/tickets/:id/messages', async (req, res) => {
  const { message } = parse(z.object({ message: body(await getSettings()) }).strict(), req.body);
  ok(res, await support.memberReply(req.user, parse(idParam, req.params.id), message, req));
});

supportRouter.post('/tickets/:id/close', async (req, res) => {
  ok(res, await support.memberClose(req.user, parse(idParam, req.params.id), req));
});

/** Help centre (FR-ACC-06): public, so it also helps people who can't sign in. */
export const helpRouter = Router();

helpRouter.get('/articles', async (req, res) => {
  const rows = await prisma.tbl_help_article.findMany({
    where: { is_activated: true, is_deleted: false },
    orderBy: [{ display_order: 'asc' }, { article_id: 'asc' }],
  });
  ok(res, rows.map((r) => ({ id: r.article_id.toString(), title: r.title, category: r.category, body: r.body, updatedAt: r.updated_date })));
});
