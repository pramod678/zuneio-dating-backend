import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { cursorQuery, idParam, pageOf, parse } from '../../../common/validate.js';
import { notFound } from '../../../common/errors.js';
import { audit } from '../../../common/audit.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { OPEN_TICKET_STATUSES, setTicketStatus, staffReply, TICKET_CATEGORIES } from '../../support/support.service.js';

/** Support and grievance queue (SRS §5 "Support": tickets, SLA, communication, escalation). */
export const supportAdminRouter = Router();

const canSupport = requirePermission('support.view');
const STATUSES = ['open', 'in_progress', 'waiting_on_member', 'resolved', 'closed'];

function ticketSummary(t, now = new Date()) {
  const open = OPEN_TICKET_STATUSES.includes(t.status);
  return {
    ticketId: t.ticket_id.toString(),
    reference: t.ticket_ref,
    userId: t.user_id.toString(),
    memberName: t.user?.profile?.display_name ?? null,
    category: t.category,
    categoryLabel: TICKET_CATEGORIES[t.category].label,
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    assignedTo: t.assigned_admin ? { adminId: t.assigned_admin.admin_id.toString(), fullName: t.assigned_admin.full_name } : null,
    openedAt: t.created_date,
    updatedAt: t.updated_date,
    dueAt: t.due_at,
    ackDueAt: t.ack_due_at,
    firstResponseAt: t.first_response_at,
    resolvedAt: t.resolved_at,
    overdue: open && t.due_at < now,
    ackOverdue: open && Boolean(t.ack_due_at) && !t.first_response_at && t.ack_due_at < now,
  };
}

const listInclude = { user: { include: { profile: { select: { display_name: true } } } }, assigned_admin: true };

supportAdminRouter.get('/support/tickets', canSupport, async (req, res) => {
  const q = parse(
    cursorQuery.extend({
      status: z.enum(['active', ...STATUSES]).default('active'),
      category: z.enum(Object.keys(TICKET_CATEGORIES)).optional(),
      assigned: z.enum(['me', 'unassigned', 'any']).default('any'),
      userId: z.string().regex(/^\d+$/).optional(),
    }),
    req.query,
  );
  const where = {
    status: q.status === 'active' ? { in: OPEN_TICKET_STATUSES } : q.status,
    ...(q.category ? { category: q.category } : {}),
    ...(q.userId ? { user_id: BigInt(q.userId) } : {}),
    ...(q.assigned === 'me' ? { assigned_admin_id: req.admin.admin_id } : q.assigned === 'unassigned' ? { assigned_admin_id: null } : {}),
    ...(q.cursor ? { ticket_id: { lt: BigInt(q.cursor) } } : {}),
  };
  const active = q.status === 'active';
  const rows = await prisma.tbl_support_ticket.findMany({
    where,
    include: listInclude,
    // Open work: most urgent first, then nearest deadline. History: newest first.
    orderBy: active ? [{ priority: 'asc' }, { due_at: 'asc' }] : [{ ticket_id: 'desc' }],
    take: active ? 200 : q.limit + 1,
  });
  const page = active ? { items: rows, nextCursor: null } : pageOf(rows, q.limit, (t) => t.ticket_id);
  const counts = await prisma.tbl_support_ticket.groupBy({ by: ['category'], where: { status: { in: OPEN_TICKET_STATUSES } }, _count: { _all: true } });
  ok(res, {
    nextCursor: page.nextCursor,
    items: page.items.map((t) => ticketSummary(t)),
    openByCategory: Object.fromEntries(counts.map((c) => [c.category, c._count._all])),
    categories: Object.entries(TICKET_CATEGORIES).map(([key, c]) => ({ key, label: c.label })),
  });
});

supportAdminRouter.get('/support/tickets/:id', canSupport, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const t = await prisma.tbl_support_ticket.findUnique({
    where: { ticket_id: id },
    include: { ...listInclude, messages: { orderBy: { message_id: 'asc' } } },
  });
  if (!t) throw notFound();
  const staffIds = [...new Set(t.messages.filter((m) => m.author_type === 'admin' && m.author_id).map((m) => m.author_id))];
  const staff = new Map((await prisma.tbl_admin_user.findMany({ where: { admin_id: { in: staffIds } }, select: { admin_id: true, full_name: true } })).map((a) => [a.admin_id, a.full_name]));
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'support.viewed', objectType: 'support_ticket', objectId: id, req });
  ok(res, {
    ...ticketSummary(t),
    resolution: t.resolution,
    accountStatus: t.user.account_status,
    messages: t.messages.map((m) => ({
      messageId: m.message_id.toString(),
      from: m.author_type === 'user' ? 'member' : 'staff',
      staffName: m.author_type === 'admin' ? (staff.get(m.author_id) ?? 'Staff') : null,
      body: m.body,
      at: m.created_date,
    })),
  });
});

supportAdminRouter.post('/support/tickets/:id/assign', canSupport, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const { toMe } = parse(z.object({ toMe: z.boolean().default(true) }), req.body ?? {});
  const t = await prisma.tbl_support_ticket.findUnique({ where: { ticket_id: id } });
  if (!t) throw notFound();
  await prisma.tbl_support_ticket.update({
    where: { ticket_id: id },
    data: { assigned_admin_id: toMe ? req.admin.admin_id : null, ...(toMe && t.status === 'open' ? { status: 'in_progress' } : {}) },
  });
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: toMe ? 'support.assigned' : 'support.unassigned', objectType: 'support_ticket', objectId: id, req });
  ok(res, { assigned: toMe });
});

supportAdminRouter.post('/support/tickets/:id/reply', canSupport, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const b = parse(
    z.object({ body: z.string().trim().min(2).max(4000), status: z.enum(['in_progress', 'waiting_on_member', 'resolved']).optional() }).strict(),
    req.body,
  );
  await staffReply(req.admin, id, b, req);
  ok(res, { replied: true });
});

supportAdminRouter.post('/support/tickets/:id/status', canSupport, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const b = parse(
    z
      .object({ status: z.enum(STATUSES), resolution: z.string().trim().max(2000).optional() })
      .strict()
      .refine((x) => !['resolved', 'closed'].includes(x.status) || x.resolution, { message: 'Say how the request was resolved', path: ['resolution'] }),
    req.body,
  );
  await setTicketStatus(req.admin, id, b, req);
  ok(res, { status: b.status });
});
