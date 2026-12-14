import { Router } from 'express';
import { prisma } from '../../../common/prisma.js';
import { redis } from '../../../common/redis.js';
import { audit } from '../../../common/audit.js';
import { notFound } from '../../../common/errors.js';
import { ok } from '../../../common/response.js';
import { getSettings } from '../../../common/settings.js';
import { idParam, parse } from '../../../common/validate.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { emailProvider } from '../../../providers/index.js';
import { accountsToLookAt, DAYS } from '../../safety/accountSignals.js';
import { SWEPT_KEY } from '../../safety/dateCheckin.service.js';
import { dueAtFor, OPEN_CASE_STATUSES } from '../../safety/safety.service.js';

/** Safety checks: accounts whose activity looks like spam or a fake profile, and how date check-ins are doing. */
export const safetyAdminRouter = Router();

safetyAdminRouter.get('/safety/accounts', requirePermission('moderation.view'), async (req, res) => {
  ok(res, { days: DAYS, items: await accountsToLookAt() });
});

/** Puts an account in the moderation queue with the reasons it was listed for. Returns the open case if there is one. */
safetyAdminRouter.post('/safety/accounts/:id/case', requirePermission('moderation.assign'), async (req, res) => {
  const id = parse(idParam, req.params.id);
  const account = (await accountsToLookAt({ limit: 1000 })).find((a) => a.userId === id.toString());
  if (!account) throw notFound('ACCOUNT_NOT_LISTED', 'This account is no longer listed');
  const PRIORITY = 2;
  const result = await prisma.$transaction(async (tx) => {
    // Same lock as member reports and chat escalation, so an account never gets two open cases.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_002}::int, ${Number(id % 2147483647n)}::int)`;
    const open = await tx.tbl_moderation_case.findFirst({ where: { subject_user_id: id, status: { in: OPEN_CASE_STATUSES } }, orderBy: { priority: 'asc' } });
    if (open) return { caseId: open.case_id.toString(), created: false };
    const reasons = account.reasons.map(({ key, text }) => ({ key, text }));
    const c = await tx.tbl_moderation_case.create({
      data: { subject_user_id: id, case_type: 'scam', priority: PRIORITY, status: 'open', origin: 'account_signals', signals: { reasons, score: account.score }, due_at: dueAtFor(PRIORITY) },
    });
    await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'case.opened_from_signals', objectType: 'moderation_case', objectId: c.case_id, metadata: { signals: reasons.map((r) => r.key) }, req }, tx);
    return { caseId: c.case_id.toString(), created: true };
  });
  ok(res, result, result.created ? 201 : 200);
});

/** Totals only: who went where, or whose contact was told, is never shown to staff. */
safetyAdminRouter.get('/safety/checkins', requirePermission('moderation.view'), async (req, res) => {
  const since = new Date(Date.now() - DAYS * 86_400_000);
  const stuckBefore = new Date(Date.now() - 10 * 60_000);
  const [s, byStatus, told, untold, contacts, swept] = await Promise.all([
    getSettings(),
    prisma.tbl_date_checkin.groupBy({ by: ['status'], where: { due_at: { gte: since } }, _count: { _all: true } }),
    prisma.tbl_date_checkin.count({ where: { alert_sent_at: { gte: since } } }),
    prisma.tbl_date_checkin.count({ where: { status: { in: ['missed', 'help'] }, alert_sent_at: null, updated_date: { gte: since, lt: stuckBefore }, user: { trusted_contact: { status: 'confirmed' } } } }),
    prisma.tbl_trusted_contact.groupBy({ by: ['status'], _count: { _all: true } }),
    redis.get(SWEPT_KEY),
  ]);
  const n = (rows, status) => rows.find((r) => r.status === status)?._count._all ?? 0;
  ok(res, {
    days: DAYS,
    enabled: s['safety.checkin_enabled'] === 1,
    canEmail: Boolean(emailProvider),
    graceMinutes: s['safety.checkin_grace_minutes'],
    lastRunAt: swept ? new Date(Number(swept)) : null,
    checkins: { planned: n(byStatus, 'scheduled'), waiting: n(byStatus, 'asked'), safe: n(byStatus, 'safe'), help: n(byStatus, 'help'), missed: n(byStatus, 'missed') },
    contactsTold: told,
    contactsNotTold: untold,
    contacts: { confirmed: n(contacts, 'confirmed'), pending: n(contacts, 'pending') },
  });
});
