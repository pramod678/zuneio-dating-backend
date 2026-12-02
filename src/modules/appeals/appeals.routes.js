import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../common/prisma.js';
import { ok } from '../../common/response.js';
import { getSettings } from '../../common/settings.js';
import { idParam, parse } from '../../common/validate.js';
import { notFound } from '../../common/errors.js';
import { memberAppealView, submitAppeal } from './appeals.service.js';

/** Member appeals (SRS endpoints: POST /api/v1/moderation/appeals, GET /api/v1/moderation/appeals/:id). */
export const appealsRouter = Router();

appealsRouter.post('/', async (req, res) => {
  const s = await getSettings();
  const body = parse(z.object({ actionId: idParam, statement: z.string().trim().min(s['appeals.statement_min']).max(s['appeals.statement_max']) }), req.body);
  ok(res, await submitAppeal(req.user, body), 201);
});

appealsRouter.get('/', async (req, res) => {
  const rows = await prisma.tbl_moderation_appeal.findMany({ where: { user_id: req.user.user_id }, orderBy: { appeal_id: 'desc' }, take: 50 });
  ok(res, { items: rows.map(memberAppealView) });
});

appealsRouter.get('/:id', async (req, res) => {
  const appeal = await prisma.tbl_moderation_appeal.findFirst({ where: { appeal_id: parse(idParam, req.params.id), user_id: req.user.user_id } });
  if (!appeal) throw notFound();
  ok(res, memberAppealView(appeal));
});
