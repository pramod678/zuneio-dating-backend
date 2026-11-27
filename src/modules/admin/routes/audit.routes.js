import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { cursorQuery, pageOf, parse } from '../../../common/validate.js';
import { verifyAuditChain } from '../../../common/audit.js';
import { requirePermission } from '../../../middleware/adminAuth.js';

/** Audit log browsing and hash-chain verification. */
export const auditRouter = Router();

auditRouter.get('/audit-log', requirePermission('audit.view'), async (req, res) => {
  const { cursor, limit, action, objectType, objectId, actorId } = parse(
    cursorQuery.extend({
      action: z.string().max(64).optional(),
      objectType: z.string().max(64).optional(),
      objectId: z.string().max(64).optional(),
      actorId: z.string().regex(/^\d+$/).optional(),
    }),
    req.query,
  );
  const rows = await prisma.tbl_audit_log.findMany({
    where: {
      ...(action ? { action: { startsWith: action } } : {}),
      ...(objectType ? { object_type: objectType } : {}),
      ...(objectId ? { object_id: objectId } : {}),
      ...(actorId ? { actor_id: BigInt(actorId) } : {}),
      ...(cursor ? { audit_id: { lt: BigInt(cursor) } } : {}),
    },
    orderBy: { audit_id: 'desc' },
    take: limit + 1,
  });
  const page = pageOf(rows, limit, (r) => r.audit_id);
  ok(res, {
    nextCursor: page.nextCursor,
    items: page.items.map((r) => ({
      auditId: r.audit_id.toString(),
      actorType: r.actor_type,
      actorId: r.actor_id?.toString() ?? null,
      action: r.action,
      objectType: r.object_type,
      objectId: r.object_id,
      reason: r.reason,
      metadata: r.metadata,
      ipAddress: r.ip_address,
      requestId: r.request_id,
      createdAt: r.created_date,
    })),
  });
});

auditRouter.get('/audit-log/verify', requirePermission('audit.view'), async (req, res) => {
  ok(res, await verifyAuditChain());
});
