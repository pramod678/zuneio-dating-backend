import { Router } from 'express';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { OPEN_TICKET_STATUSES } from '../../support/support.service.js';

/** Overview dashboard counters. */
export const dashboardRouter = Router();

dashboardRouter.get('/dashboard', requirePermission('dashboard.view'), async (req, res) => {
  const since7 = new Date(Date.now() - 7 * 86_400_000);
  const since1 = new Date(Date.now() - 86_400_000);
  const [byStatus, registrations7d, active24h, matches7d, openCases, overdueCases, pendingMedia, pendingBans, reports7d, messages24h, autoEscalated7d, pendingAppeals, overdueAppeals, pendingRoleChanges, pendingVerifications, openTickets] = await Promise.all([
    prisma.tbl_user_master.groupBy({ by: ['account_status'], _count: true }),
    prisma.tbl_user_master.count({ where: { created_date: { gte: since7 } } }),
    prisma.tbl_user_master.count({ where: { last_active_at: { gte: since1 } } }),
    prisma.tbl_match_master.count({ where: { matched_at: { gte: since7 } } }),
    prisma.tbl_moderation_case.groupBy({ by: ['priority'], where: { status: { in: ['open', 'in_review', 'escalated'] } }, _count: true }),
    prisma.tbl_moderation_case.count({ where: { status: { in: ['open', 'in_review', 'escalated'] }, due_at: { lt: new Date() } } }),
    prisma.tbl_profile_media.count({ where: { moderation_status: 'pending_review', is_deleted: false } }),
    prisma.tbl_enforcement_action.count({ where: { approval_status: 'pending_approval' } }),
    prisma.tbl_user_report.count({ where: { created_date: { gte: since7 } } }),
    prisma.tbl_message.count({ where: { created_date: { gte: since1 } } }),
    prisma.tbl_moderation_case.count({ where: { origin: 'automated', created_date: { gte: since7 } } }),
    prisma.tbl_moderation_appeal.count({ where: { status: 'pending' } }),
    prisma.tbl_moderation_appeal.count({ where: { status: 'pending', due_at: { lt: new Date() } } }),
    prisma.tbl_admin_role_change_request.count({ where: { status: 'pending_approval' } }),
    prisma.tbl_user_verification.count({ where: { status: 'pending' } }),
    prisma.tbl_support_ticket.count({ where: { status: { in: OPEN_TICKET_STATUSES } } }),
  ]);
  ok(res, {
    usersByStatus: Object.fromEntries(byStatus.map((r) => [r.account_status, r._count])),
    registrations7d,
    active24h,
    matches7d,
    reports7d,
    openCasesByPriority: Object.fromEntries(openCases.map((r) => [r.priority, r._count])),
    overdueCases,
    pendingMedia,
    pendingBans,
    messages24h,
    autoEscalated7d,
    pendingAppeals,
    overdueAppeals,
    pendingRoleChanges,
    pendingVerifications,
    openTickets,
  });
});
