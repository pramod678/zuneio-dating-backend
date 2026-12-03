import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { pageQuery, paginate, parse } from '../../../common/validate.js';
import { verifyAuditChain } from '../../../common/audit.js';
import { requirePermission } from '../../../middleware/adminAuth.js';

/** Audit log browsing and hash-chain verification. */
export const auditRouter = Router();

auditRouter.get('/audit-log', requirePermission('audit.view'), async (req, res) => {
  const { skip, limit, action, objectType, objectId, actorId, untilId } = parse(
    pageQuery.extend({
      // Snapshot: later pages stay on the entries that existed when page 1 loaded, as new ones keep arriving.
      untilId: z.string().regex(/^\d{1,19}$/).optional(),
      action: z.string().max(64).optional(),
      objectType: z.string().max(64).optional(),
      objectId: z.string().max(64).optional(),
      actorId: z.string().regex(/^\d+$/).optional(),
    }),
    req.query,
  );
  const { rows, meta } = await paginate(prisma.tbl_audit_log, {
    where: {
      ...(action ? { action: { startsWith: action } } : {}),
      ...(objectType ? { object_type: objectType } : {}),
      ...(objectId ? { object_id: objectId } : {}),
      ...(actorId ? { actor_id: BigInt(actorId) } : {}),
      ...(untilId ? { audit_id: { lte: BigInt(untilId) } } : {}),
    },
    orderBy: { audit_id: 'desc' },
    skip,
    limit,
  });
  ok(res, {
    ...meta,
    items: rows.map((r) => ({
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
