import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../common/prisma.js';
import { ok } from '../../common/response.js';
import { getSettings } from '../../common/settings.js';
import { idParam, parse } from '../../common/validate.js';
import { blockUser, createReport, safetyStatus, unblockUser } from './safety.service.js';

const reportBody = (s) => z.object({
  reportedUserId: idParam,
  contentType: z.enum(['profile', 'photo', 'prompt', 'message', 'call']),
  contentRef: z.string().max(64).optional(),
  reasonCode: z.string().max(64),
  details: z.string().trim().max(s['reports.details_max']).optional(),
  alsoBlock: z.boolean().optional(),
});

/** Block/report stay available to every member, including restricted ones (SRS §1.2). */
export const safetyRouter = Router();

safetyRouter.post('/users/:id/block', async (req, res) => {
  ok(res, await blockUser(req.user.user_id, parse(idParam, req.params.id)));
});

safetyRouter.delete('/users/:id/block', async (req, res) => {
  ok(res, await unblockUser(req.user.user_id, parse(idParam, req.params.id)));
});

safetyRouter.get('/me/blocks', async (req, res) => {
  const rows = await prisma.tbl_user_block.findMany({
    where: { blocker_user_id: req.user.user_id },
    include: { blocked: { include: { profile: { select: { display_name: true } } } } },
    orderBy: { block_id: 'desc' },
  });
  ok(res, rows.map((b) => ({ userId: b.blocked_user_id.toString(), displayName: b.blocked.profile?.display_name ?? 'Member', blockedAt: b.created_date })));
});

safetyRouter.post('/reports', async (req, res) => {
  const body = parse(reportBody(await getSettings()), req.body);
  const key = req.get('idempotency-key');
  const idempotencyKey = key && /^[\w-]{8,64}$/.test(key) ? key : undefined;
  ok(res, await createReport(req.user.user_id, body, idempotencyKey), 201);
});

safetyRouter.get('/report-reasons', async (req, res) => {
  const rows = await prisma.tbl_report_reason_master.findMany({ where: { is_activated: true, is_deleted: false }, orderBy: [{ display_order: 'asc' }, { reason_code: 'asc' }] });
  ok(res, rows.map((r) => ({ code: r.reason_code, label: r.label, icon: r.icon })));
});

safetyRouter.get('/safety/status', async (req, res) => {
  ok(res, await safetyStatus(req.user));
});
