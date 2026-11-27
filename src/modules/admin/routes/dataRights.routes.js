import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { cursorQuery, idParam, pageOf, parse } from '../../../common/validate.js';
import { conflict, notFound } from '../../../common/errors.js';
import { audit } from '../../../common/audit.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { OPEN_TICKET_STATUSES } from '../../support/support.service.js';

/**
 * Data-rights queue (SRS §5): deletion requests against their due dates, exports, and the
 * correction, access and grievance tickets. Staff can place a legal hold on a deletion (an open
 * investigation or a legal request) but cannot speed one up or erase an account themselves.
 */
export const dataRightsRouter = Router();
const canManage = requirePermission('data_rights.manage');
const DATA_CATEGORIES = ['data_access', 'data_correction', 'grievance'];

function deletionSummary(r) {
  return {
    requestId: r.request_id.toString(),
    userId: r.user_id.toString(),
    memberName: r.user?.profile?.display_name ?? null,
    status: r.status,
    reason: r.reason,
    requestedAt: r.created_date,
    dueAt: r.due_at,
    cancelledAt: r.cancelled_at,
    completedAt: r.completed_at,
    legalHold: r.legal_hold,
    holdReason: r.hold_reason,
  };
}

dataRightsRouter.get('/data-rights/summary', canManage, async (req, res) => {
  const now = new Date();
  const soon = new Date(now.getTime() + 3 * 86_400_000);
  const [pending, dueSoon, held, completed30, exports30, tickets, overdue, ackOverdue] = await Promise.all([
    prisma.tbl_user_deletion_request.count({ where: { status: 'pending' } }),
    prisma.tbl_user_deletion_request.count({ where: { status: 'pending', legal_hold: false, due_at: { lte: soon } } }),
    prisma.tbl_user_deletion_request.count({ where: { status: 'pending', legal_hold: true } }),
    prisma.tbl_user_deletion_request.count({ where: { status: 'completed', completed_at: { gte: new Date(now.getTime() - 30 * 86_400_000) } } }),
    prisma.tbl_data_export.groupBy({ by: ['status'], where: { created_date: { gte: new Date(now.getTime() - 30 * 86_400_000) } }, _count: { _all: true } }),
    prisma.tbl_support_ticket.groupBy({ by: ['category'], where: { category: { in: DATA_CATEGORIES }, status: { in: OPEN_TICKET_STATUSES } }, _count: { _all: true } }),
    prisma.tbl_support_ticket.count({ where: { category: { in: DATA_CATEGORIES }, status: { in: OPEN_TICKET_STATUSES }, due_at: { lt: now } } }),
    prisma.tbl_support_ticket.count({ where: { category: 'grievance', status: { in: OPEN_TICKET_STATUSES }, first_response_at: null, ack_due_at: { lt: now } } }),
  ]);
  ok(res, {
    deletions: { pending, dueWithin3Days: dueSoon, onHold: held, completedLast30Days: completed30 },
    exportsLast30Days: Object.fromEntries(exports30.map((e) => [e.status, e._count._all])),
    openRequests: Object.fromEntries(DATA_CATEGORIES.map((c) => [c, tickets.find((t) => t.category === c)?._count._all ?? 0])),
    overdueRequests: overdue,
    grievancesAwaitingAcknowledgement: ackOverdue,
  });
});

dataRightsRouter.get('/data-rights/deletions', canManage, async (req, res) => {
  const q = parse(cursorQuery.extend({ status: z.enum(['pending', 'cancelled', 'completed']).default('pending') }), req.query);
  const rows = await prisma.tbl_user_deletion_request.findMany({
    where: { status: q.status, ...(q.cursor ? { request_id: { lt: BigInt(q.cursor) } } : {}) },
    include: { user: { include: { profile: { select: { display_name: true } } } } },
    orderBy: q.status === 'pending' ? [{ due_at: 'asc' }] : [{ request_id: 'desc' }],
    take: q.status === 'pending' ? 200 : q.limit + 1,
  });
  const page = q.status === 'pending' ? { items: rows, nextCursor: null } : pageOf(rows, q.limit, (r) => r.request_id);
  ok(res, { nextCursor: page.nextCursor, items: page.items.map(deletionSummary) });
});

dataRightsRouter.post('/data-rights/deletions/:id/hold', canManage, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const { reason } = parse(z.object({ reason: z.string().trim().min(10).max(500) }).strict(), req.body);
  const r = await prisma.tbl_user_deletion_request.findUnique({ where: { request_id: id } });
  if (!r) throw notFound();
  if (r.status !== 'pending') throw conflict('DATA_RIGHTS_NOT_PENDING', 'Only a scheduled deletion can be put on hold');
  await prisma.tbl_user_deletion_request.update({ where: { request_id: id }, data: { legal_hold: true, hold_reason: reason, hold_by: req.admin.admin_id } });
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'data_rights.hold_placed', objectType: 'deletion_request', objectId: id, reason, req });
  ok(res, { legalHold: true });
});

dataRightsRouter.delete('/data-rights/deletions/:id/hold', canManage, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const { reason } = parse(z.object({ reason: z.string().trim().min(5).max(500) }).strict(), req.body ?? {});
  const r = await prisma.tbl_user_deletion_request.findUnique({ where: { request_id: id } });
  if (!r) throw notFound();
  if (!r.legal_hold) throw conflict('DATA_RIGHTS_NOT_HELD', 'This deletion is not on hold');
  // Released past its date, the account is erased by the next sweep.
  await prisma.tbl_user_deletion_request.update({ where: { request_id: id }, data: { legal_hold: false, hold_reason: null, hold_by: null } });
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'data_rights.hold_released', objectType: 'deletion_request', objectId: id, reason, req });
  ok(res, { legalHold: false });
});

/** Export metadata only: staff never see or download a member's export file. */
dataRightsRouter.get('/data-rights/exports', canManage, async (req, res) => {
  const { cursor, limit } = parse(cursorQuery, req.query);
  const rows = await prisma.tbl_data_export.findMany({
    where: cursor ? { export_id: { lt: BigInt(cursor) } } : {},
    orderBy: { export_id: 'desc' },
    take: limit + 1,
  });
  const page = pageOf(rows, limit, (e) => e.export_id);
  ok(res, {
    nextCursor: page.nextCursor,
    items: page.items.map((e) => ({
      exportId: e.export_id.toString(),
      userId: e.user_id.toString(),
      status: e.status,
      requestedAt: e.created_date,
      readyAt: e.completed_at,
      expiresAt: e.expires_at,
      downloadedAt: e.downloaded_at,
      sizeBytes: e.size_bytes,
    })),
  });
});
