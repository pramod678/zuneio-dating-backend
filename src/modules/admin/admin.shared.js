import { z } from 'zod';

/** Helpers shared by the admin feature routers. */
export const ENFORCEMENT_TYPES = ['warning', 'content_removal', 'temporary_restriction', 'suspension', 'permanent_ban'];
export const idList = z.array(z.string().regex(/^\d+$/)).max(20).optional();
export const enforcementBody = z.object({
  actionType: z.enum(ENFORCEMENT_TYPES),
  reasonCode: z.string().min(2).max(64),
  notes: z.string().trim().max(2000).optional(),
  durationHours: z.number().int().min(1).max(24 * 365).optional(),
  mediaIds: idList,
  promptIds: idList,
  vouchIds: idList,
  storyIds: idList,
  postIds: idList,
  commentIds: idList,
});

export const mask = (v, keep = 2) => (v ? `${v.slice(0, keep + 1)}${'•'.repeat(Math.max(3, v.length - keep * 2 - 1))}${v.slice(-keep)}` : null);

export function enforcementView(a) {
  return {
    actionId: a.action_id.toString(),
    userId: a.user_id.toString(),
    caseId: a.case_id?.toString() ?? null,
    actionType: a.action_type,
    reasonCode: a.reason_code,
    notes: a.notes,
    startsAt: a.starts_at,
    endsAt: a.ends_at,
    approvalStatus: a.approval_status,
    issuedBy: a.issued_by.toString(),
    approvedBy: a.approved_by?.toString() ?? null,
    revokedAt: a.revoked_at,
    createdAt: a.created_date,
  };
}
