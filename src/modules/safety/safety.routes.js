import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../common/prisma.js';
import { forbidden } from '../../common/errors.js';
import { ok } from '../../common/response.js';
import { getSettings } from '../../common/settings.js';
import { idParam, parse } from '../../common/validate.js';
import { dateNow } from './dateNow.js';
import { answerCheckin, cancelCheckin, checkinsAvailable, checkinsFor, setCheckin } from './dateCheckin.service.js';
import { messageFilter, saveMessageFilter } from '../chat/messageFilter.js';
import { contactOf, contactView, removeContact, saveContact } from './trustedContact.js';
import { blockUser, createReport, safetyStatus, unblockUser } from './safety.service.js';

const reportBody = (s) => z.object({
  reportedUserId: idParam,
  contentType: z.enum(['profile', 'photo', 'prompt', 'message', 'call', 'shared', 'group', 'story', 'post', 'comment']),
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

/** The date they are on now, or null. The app shows the emergency button while there is one. */
safetyRouter.get('/safety/date-now', async (req, res) => ok(res, { date: await dateNow(req.user.user_id) }));

/** What to hide from incoming messages until the member chooses to look. Free for everyone. */
safetyRouter.get('/safety/message-filter', async (req, res) => ok(res, await messageFilter(req.user.user_id)));

safetyRouter.put('/safety/message-filter', async (req, res) => {
  const rule = z.boolean();
  const body = parse(z.object({ offensive: rule, money: rule, contact: rule, words: z.array(z.string().max(200)).max(200) }).strict(), req.body);
  ok(res, await saveMessageFilter(req.user.user_id, body));
});

// ─────────────────────────────────────────────── Date check-ins. Like blocking, open to restricted members too.

safetyRouter.get('/safety/checkins', async (req, res) => ok(res, await checkinsFor(req.user.user_id)));

safetyRouter.put('/safety/contact', async (req, res) => {
  const body = parse(z.object({ name: z.string().trim().min(1).max(40), email: z.email().max(254) }), req.body);
  if (!checkinsAvailable(await getSettings())) throw forbidden('CHECKIN_OFF', 'Date check-ins aren’t available at the moment');
  ok(res, await saveContact(req.user, body));
});

safetyRouter.delete('/safety/contact', async (req, res) => {
  await removeContact(req.user.user_id);
  ok(res, contactView(await contactOf(req.user.user_id)));
});

safetyRouter.put('/safety/plans/:planId/checkin', async (req, res) => {
  const body = parse(z.object({ dueAt: z.coerce.date(), utcOffsetMinutes: z.number().int().min(-840).max(840) }), req.body);
  ok(res, await setCheckin(req.user.user_id, parse(idParam, req.params.planId), body));
});

safetyRouter.delete('/safety/checkins/:id', async (req, res) => {
  await cancelCheckin(req.user.user_id, parse(idParam, req.params.id));
  ok(res, { cancelled: true });
});

safetyRouter.post('/safety/checkins/:id/answer', async (req, res) => {
  const { answer } = parse(z.object({ answer: z.enum(['safe', 'help']) }), req.body);
  ok(res, await answerCheckin(req.user.user_id, parse(idParam, req.params.id), answer));
});
