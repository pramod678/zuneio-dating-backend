import { Prisma } from '@prisma/client';
import { prisma } from '../../common/prisma.js';
import { audit } from '../../common/audit.js';
import { referenceCode } from '../../common/crypto.js';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { notify } from '../notifications/notifications.service.js';
import { syncRestrictionFields } from '../admin/enforcement.service.js';
import { recomputeEligibility } from '../profiles/profile.helpers.js';

/** Warnings are informational; every other enforcement decision can be appealed once (FR-SAFE-08). */
const APPEALABLE = new Set(['content_removal', 'temporary_restriction', 'suspension', 'permanent_ban']);

/** Adds Monday–Friday days in UTC. Public holidays are not modelled yet. */
export function addBusinessDays(from, days) {
  const d = new Date(from);
  let left = days;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) left -= 1;
  }
  return d;
}

export function appealEligibility(action, windowDays, now = new Date()) {
  if (action.appeal) return 'already_appealed';
  if (!APPEALABLE.has(action.action_type)) return 'not_appealable';
  if (action.approval_status !== 'approved' || action.revoked_at) return 'not_active';
  if (now - action.created_date > windowDays * 86_400_000) return 'window_closed';
  return 'eligible';
}

export function memberAppealView(a) {
  return {
    appealId: a.appeal_id.toString(),
    referenceCode: a.reference_code,
    actionId: a.action_id.toString(),
    status: a.status,
    submittedAt: a.created_date,
    dueAt: a.due_at,
    decidedAt: a.decided_at,
  };
}

const NOT_ELIGIBLE = {
  not_appealable: 'Warnings cannot be appealed.',
  not_active: 'This decision is no longer in effect.',
  window_closed: 'The time to appeal this decision has passed.',
};

export async function submitAppeal(user, { actionId, statement }) {
  const action = await prisma.tbl_enforcement_action.findFirst({ where: { action_id: actionId, user_id: user.user_id }, include: { appeal: true } });
  if (!action) throw notFound();
  const s = await getSettings();
  const eligibility = appealEligibility(action, s['appeals.window_days']);
  if (eligibility === 'already_appealed') throw conflict('APPEAL_EXISTS', 'You have already appealed this decision');
  if (eligibility !== 'eligible') throw badRequest('APPEAL_NOT_ELIGIBLE', NOT_ELIGIBLE[eligibility]);

  try {
    const appeal = await prisma.$transaction(async (tx) => {
      const created = await tx.tbl_moderation_appeal.create({
        data: {
          reference_code: referenceCode('ZA'),
          action_id: actionId,
          user_id: user.user_id,
          statement,
          due_at: addBusinessDays(new Date(), s['appeals.sla_business_days']),
        },
      });
      await audit(
        { actorType: 'user', actorId: user.user_id, action: 'appeal.submitted', objectType: 'appeal', objectId: created.appeal_id, metadata: { actionId: actionId.toString() } },
        tx,
      );
      return created;
    });
    return memberAppealView(appeal);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw conflict('APPEAL_EXISTS', 'You have already appealed this decision');
    throw err;
  }
}

/**
 * Decides an appeal. The reviewer must not have issued or approved the original action
 * (FR-SAFE-08 "different authorized reviewer"). Overturning revokes the action and restores
 * removed content; both outcomes are audit-logged and the member is told.
 */
export async function decideAppeal({ admin, appealId, overturn, notes, req }) {
  const appeal = await prisma.tbl_moderation_appeal.findUnique({ where: { appeal_id: appealId }, include: { action: true } });
  if (!appeal) throw notFound();
  if (appeal.status !== 'pending') throw conflict('APPEAL_ALREADY_DECIDED', 'This appeal has already been decided');
  const { action } = appeal;
  if (action.issued_by === admin.admin_id || action.approved_by === admin.admin_id) {
    throw forbidden('APPEAL_REVIEWER_CONFLICT', 'You took part in the original decision, so another reviewer must decide this appeal');
  }

  await prisma.$transaction(async (tx) => {
    const updated = await tx.tbl_moderation_appeal.updateMany({
      where: { appeal_id: appealId, status: 'pending' },
      data: { status: overturn ? 'overturned' : 'upheld', decided_by: admin.admin_id, decided_at: new Date(), decision_notes: notes },
    });
    if (!updated.count) throw conflict('APPEAL_ALREADY_DECIDED', 'This appeal has already been decided');
    if (overturn) {
      if (!action.revoked_at) {
        await tx.tbl_enforcement_action.update({ where: { action_id: action.action_id }, data: { revoked_at: new Date(), revoked_by: admin.admin_id } });
      }
      const refs = action.content_refs ?? {};
      if (refs.mediaIds?.length) {
        await tx.tbl_profile_media.updateMany({
          where: { user_id: action.user_id, media_id: { in: refs.mediaIds.map(BigInt) }, moderation_status: 'rejected', is_deleted: false },
          data: { moderation_status: 'approved', rejection_reason: null, reviewed_by: admin.admin_id, reviewed_at: new Date() },
        });
      }
      if (refs.promptIds?.length) {
        await tx.tbl_user_prompt_answer.updateMany({
          where: { user_id: action.user_id, prompt_id: { in: refs.promptIds.map(BigInt) }, moderation_status: 'rejected' },
          data: { moderation_status: 'approved' },
        });
      }
      // The member chooses again whether what a friend wrote shows.
      if (refs.vouchIds?.length) await tx.tbl_friend_vouch.updateMany({ where: { user_id: action.user_id, vouch_id: { in: refs.vouchIds.map(BigInt) }, status: 'removed' }, data: { status: 'hidden' } });
      const back = { data: { status: 'live', removed_at: null } };
      if (refs.postIds?.length) await tx.tbl_club_post.updateMany({ where: { user_id: action.user_id, post_id: { in: refs.postIds.map(BigInt) }, status: 'removed' }, ...back });
      if (refs.commentIds?.length) await tx.tbl_club_comment.updateMany({ where: { user_id: action.user_id, comment_id: { in: refs.commentIds.map(BigInt) }, status: 'removed' }, ...back });
      await syncRestrictionFields(action.user_id, tx);
    }
    await audit(
      {
        actorType: 'admin',
        actorId: admin.admin_id,
        action: overturn ? 'appeal.overturned' : 'appeal.upheld',
        objectType: 'appeal',
        objectId: appealId,
        reason: notes,
        metadata: { actionId: action.action_id.toString(), userId: action.user_id.toString(), actionType: action.action_type },
        req,
      },
      tx,
    );
  });

  if (overturn) await recomputeEligibility(action.user_id);
  await notify(action.user_id, {
    category: 'safety',
    title: 'Appeal decision',
    body: overturn ? 'Your appeal was successful and the decision has been reversed.' : 'We reviewed your appeal. The original decision stands.',
    deepLink: 'zuneio://safety/status',
  });
  return { status: overturn ? 'overturned' : 'upheld' };
}
