import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { idParam, pageQuery, paginate, parse } from '../../../common/validate.js';
import { notFound } from '../../../common/errors.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { decideAppeal } from '../../appeals/appeals.service.js';
import { enforcementView } from '../admin.shared.js';

/** Appeals queue (FR-SAFE-08): oldest deadline first; decided by someone outside the original decision. */
export const appealsRouter = Router();
const guard = requirePermission('appeals.review');

const appealInclude = {
  user: { include: { profile: { select: { display_name: true } } } },
  action: true,
  reviewer: { select: { admin_id: true, full_name: true } },
};

function appealView(a, me) {
  const conflicted = a.action.issued_by === me || a.action.approved_by === me;
  return {
    appealId: a.appeal_id.toString(),
    referenceCode: a.reference_code,
    status: a.status,
    member: { userId: a.user_id.toString(), displayName: a.user.profile?.display_name ?? null },
    action: enforcementView(a.action),
    dueAt: a.due_at,
    overdue: a.status === 'pending' && a.due_at < new Date(),
    submittedAt: a.created_date,
    decidedBy: a.reviewer ? { adminId: a.reviewer.admin_id.toString(), fullName: a.reviewer.full_name } : null,
    decidedAt: a.decided_at,
    canDecide: a.status === 'pending' && !conflicted,
    conflictReason: conflicted ? 'You took part in the original decision' : null,
  };
}

appealsRouter.get('/appeals', guard, async (req, res) => {
  const { status, skip, limit } = parse(pageQuery.extend({ status: z.enum(['pending', 'upheld', 'overturned']).default('pending') }), req.query);
  const { rows, meta } = await paginate(prisma.tbl_moderation_appeal, {
    where: { status },
    include: appealInclude,
    orderBy: status === 'pending' ? [{ due_at: 'asc' }, { appeal_id: 'asc' }] : [{ decided_at: 'desc' }, { appeal_id: 'desc' }],
    skip,
    limit,
  });
  ok(res, { ...meta, items: rows.map((a) => appealView(a, req.admin.admin_id)) });
});

appealsRouter.get('/appeals/:id', guard, async (req, res) => {
  const a = await prisma.tbl_moderation_appeal.findUnique({ where: { appeal_id: parse(idParam, req.params.id) }, include: appealInclude });
  if (!a) throw notFound();
  const history = await prisma.tbl_enforcement_action.count({ where: { user_id: a.user_id, approval_status: 'approved', action_id: { not: a.action_id } } });
  ok(res, { ...appealView(a, req.admin.admin_id), statement: a.statement, decisionNotes: a.decision_notes, caseId: a.action.case_id?.toString() ?? null, otherActions: history });
});

appealsRouter.post('/appeals/:id/decision', guard, async (req, res) => {
  const { decision, notes } = parse(z.object({ decision: z.enum(['uphold', 'overturn']), notes: z.string().trim().min(5).max(2000) }), req.body);
  ok(res, await decideAppeal({ admin: req.admin, appealId: parse(idParam, req.params.id), overturn: decision === 'overturn', notes, req }));
});
