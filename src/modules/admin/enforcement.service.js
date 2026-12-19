import { prisma } from '../../common/prisma.js';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { audit } from '../../common/audit.js';
import { notify } from '../notifications/notifications.service.js';
import { recomputeEligibility } from '../profiles/profile.helpers.js';
import { disconnectUser } from '../../realtime/socket.js';
import { endCallsForUser } from '../calls/calls.service.js';
import { leaveAllGroups } from '../groups/groups.service.js';
import { leaveVoiceRooms } from '../groups/voice.service.js';

const TIMED = new Set(['temporary_restriction', 'suspension']);

/**
 * Recompute restricted_until / suspended_until / banned_at from the active, approved,
 * un-revoked enforcement actions. The user row is a cache of the enforcement ledger.
 */
export async function syncRestrictionFields(userId, db = prisma) {
  const now = new Date();
  const active = await db.tbl_enforcement_action.findMany({
    where: { user_id: userId, approval_status: 'approved', revoked_at: null, OR: [{ ends_at: null }, { ends_at: { gt: now } }] },
  });
  const latest = (type) =>
    active.filter((a) => a.action_type === type).reduce((max, a) => (!max || (a.ends_at && a.ends_at > max) ? a.ends_at : max), null);
  const ban = active.find((a) => a.action_type === 'permanent_ban');
  await db.tbl_user_master.update({
    where: { user_id: userId },
    data: {
      restricted_until: latest('temporary_restriction'),
      suspended_until: latest('suspension'),
      banned_at: ban ? ban.approved_at ?? ban.created_date : null,
      ...(ban ? { discovery_eligible: false } : {}),
    },
  });
}

async function applyEffects(action, { mediaIds = [], promptIds = [], vouchIds = [], storyIds = [], postIds = [], commentIds = [] } = {}, tx) {
  if (action.action_type === 'content_removal') {
    const media = await tx.tbl_profile_media.findMany({
      where: { user_id: action.user_id, media_id: { in: mediaIds.map(BigInt) }, is_deleted: false },
    });
    for (const m of media) {
      await tx.tbl_profile_media.update({
        where: { media_id: m.media_id },
        data: { moderation_status: 'rejected', rejection_reason: action.reason_code, reviewed_by: action.issued_by, reviewed_at: new Date() },
      });
    }
    if (promptIds.length) {
      await tx.tbl_user_prompt_answer.updateMany({
        where: { user_id: action.user_id, prompt_id: { in: promptIds.map(BigInt) } },
        data: { moderation_status: 'rejected' },
      });
    }
    // What a friend wrote (modules/vouches).
    if (vouchIds.length) await tx.tbl_friend_vouch.updateMany({ where: { user_id: action.user_id, vouch_id: { in: vouchIds.map(BigInt) }, status: { not: 'invited' } }, data: { status: 'removed' } });
    // Out of sight at once; the stories sweep deletes it and its photo.
    if (storyIds.length) await tx.tbl_story.updateMany({ where: { user_id: action.user_id, story_id: { in: storyIds.map(BigInt) } }, data: { expires_at: new Date() } });
    // In clubs: kept until the time to appeal is over (community.data.js), so a decision can be undone.
    const takenDown = { data: { status: 'removed', removed_at: new Date() } };
    if (postIds.length) await tx.tbl_club_post.updateMany({ where: { user_id: action.user_id, post_id: { in: postIds.map(BigInt) }, status: 'live' }, ...takenDown });
    if (commentIds.length) await tx.tbl_club_comment.updateMany({ where: { user_id: action.user_id, comment_id: { in: commentIds.map(BigInt) }, status: 'live' }, ...takenDown });
  }
  if (action.action_type === 'permanent_ban') {
    await tx.tbl_user_session.updateMany({
      where: { user_id: action.user_id, revoked_at: null },
      data: { revoked_at: new Date(), revoked_reason: 'banned' },
    });
  }
  await syncRestrictionFields(action.user_id, tx);
}

const USER_MESSAGE = {
  warning: 'We sent you a warning about our community guidelines.',
  content_removal: 'Something you shared was removed for breaking our guidelines.',
  temporary_restriction: 'Your account is temporarily restricted.',
  suspension: 'Your account has been suspended.',
  permanent_ban: 'Your account has been permanently banned.',
};

async function notifyMember(action) {
  // Banned members have no session to read in-app notices; email follows in a later milestone.
  if (action.action_type === 'permanent_ban') return;
  await notify(action.user_id, {
    category: 'safety',
    title: 'Account notice',
    body: `${USER_MESSAGE[action.action_type]} Open Safety status for details and how to appeal.`,
    deepLink: 'zuneio://safety/status',
  });
}

/**
 * Enforcement ladder (FR-SAFE-07). Permanent bans need a second authorized reviewer
 * ("four-eyes", SRS §4) and stay pending until approved.
 */
export async function issueEnforcement({ admin, permissions, userId, actionType, reasonCode, notes, durationHours, caseId, mediaIds, promptIds, vouchIds, storyIds, postIds, commentIds, req }) {
  const user = await prisma.tbl_user_master.findUnique({ where: { user_id: userId } });
  if (!user) throw notFound();

  if (actionType === 'permanent_ban') {
    if (!permissions.has('enforcement.ban.request')) throw forbidden('ADMIN_FORBIDDEN', 'You cannot request a permanent ban');
  } else if (!permissions.has('moderation.action')) {
    throw forbidden('ADMIN_FORBIDDEN', 'You do not have permission to do this');
  }
  if (TIMED.has(actionType) && !durationHours) throw badRequest('VALIDATION_FAILED', 'Choose a duration');
  if (actionType === 'content_removal' && !mediaIds?.length && !promptIds?.length && !vouchIds?.length && !storyIds?.length && !postIds?.length && !commentIds?.length) {
    throw badRequest('VALIDATION_FAILED', 'Choose the content to remove');
  }

  const pending = actionType === 'permanent_ban';
  const action = await prisma.$transaction(async (tx) => {
    const created = await tx.tbl_enforcement_action.create({
      data: {
        user_id: userId,
        case_id: caseId ?? null,
        action_type: actionType,
        reason_code: reasonCode,
        notes: notes ?? null,
        ends_at: TIMED.has(actionType) ? new Date(Date.now() + durationHours * 3_600_000) : null,
        approval_status: pending ? 'pending_approval' : 'approved',
        content_refs: actionType === 'content_removal' ? { mediaIds: mediaIds ?? [], promptIds: promptIds ?? [], vouchIds: vouchIds ?? [], ...(storyIds?.length ? { storyIds } : {}), ...(postIds?.length ? { postIds } : {}), ...(commentIds?.length ? { commentIds } : {}) } : undefined,
        issued_by: admin.admin_id,
        ...(pending ? {} : { approved_by: admin.admin_id, approved_at: new Date() }),
      },
    });
    if (!pending) await applyEffects(created, { mediaIds, promptIds, vouchIds, storyIds, postIds, commentIds }, tx);
    await audit(
      {
        actorType: 'admin',
        actorId: admin.admin_id,
        action: pending ? 'enforcement.ban_requested' : `enforcement.${actionType}`,
        objectType: 'user',
        objectId: userId,
        reason: reasonCode,
        metadata: { actionId: created.action_id.toString(), caseId: caseId?.toString() ?? null, durationHours: durationHours ?? null },
        req,
      },
      tx,
    );
    return created;
  });

  if (!pending) {
    await recomputeEligibility(userId);
    await notifyMember(action);
    if (actionType === 'suspension') disconnectUser(userId);
    if (['temporary_restriction', 'suspension', 'permanent_ban'].includes(actionType)) {
      await endCallsForUser(userId, 'restricted');
      await leaveVoiceRooms(userId);
    }
  }
  return action;
}

export async function decideBan({ admin, actionId, approve, notes, req }) {
  const action = await prisma.tbl_enforcement_action.findUnique({ where: { action_id: actionId } });
  if (!action || action.action_type !== 'permanent_ban') throw notFound();
  if (action.approval_status !== 'pending_approval') throw conflict('ENFORCEMENT_ALREADY_DECIDED', 'This request was already decided');
  if (action.issued_by === admin.admin_id) {
    throw forbidden('ENFORCEMENT_SAME_REVIEWER', 'A different reviewer must approve a ban you requested');
  }

  const updated = await prisma.$transaction(async (tx) => {
    const a = await tx.tbl_enforcement_action.update({
      where: { action_id: actionId },
      data: {
        approval_status: approve ? 'approved' : 'rejected',
        approved_by: admin.admin_id,
        approved_at: new Date(),
        ...(notes ? { notes: `${action.notes ?? ''}\n[review] ${notes}`.trim() } : {}),
      },
    });
    if (approve) await applyEffects(a, {}, tx);
    if (action.case_id) {
      await tx.tbl_moderation_case.update({
        where: { case_id: action.case_id },
        data: approve
          ? { status: 'actioned', decision: 'permanent_ban', resolved_by: admin.admin_id, resolved_at: new Date() }
          : { status: 'in_review', decision: null },
      });
    }
    await audit(
      {
        actorType: 'admin',
        actorId: admin.admin_id,
        action: approve ? 'enforcement.ban_approved' : 'enforcement.ban_rejected',
        objectType: 'user',
        objectId: action.user_id,
        metadata: { actionId: actionId.toString(), requestedBy: action.issued_by.toString() },
        req,
      },
      tx,
    );
    return a;
  });
  if (approve) {
    await recomputeEligibility(action.user_id);
    disconnectUser(action.user_id);
    await endCallsForUser(action.user_id, 'restricted');
    await leaveVoiceRooms(action.user_id);
    await leaveAllGroups(action.user_id);
  }
  return updated;
}

export async function revokeEnforcement({ admin, actionId, reason, req }) {
  const action = await prisma.tbl_enforcement_action.findUnique({ where: { action_id: actionId } });
  if (!action || action.revoked_at || action.approval_status !== 'approved') throw notFound();
  await prisma.$transaction(async (tx) => {
    await tx.tbl_enforcement_action.update({ where: { action_id: actionId }, data: { revoked_at: new Date(), revoked_by: admin.admin_id } });
    await syncRestrictionFields(action.user_id, tx);
    await audit(
      { actorType: 'admin', actorId: admin.admin_id, action: 'enforcement.revoked', objectType: 'user', objectId: action.user_id, reason, metadata: { actionId: actionId.toString() }, req },
      tx,
    );
  });
  await recomputeEligibility(action.user_id);
}

/** Photo review decision (FR-SAFE-03). */
/**
 * A staff decision on a photo waiting for review, or on one the automatic check approved and no
 * person has looked at yet (approve = confirm it, reject = take it down).
 */
export async function reviewMedia({ admin, mediaId, approve, reasonCode, req }) {
  const media = await prisma.tbl_profile_media.findUnique({ where: { media_id: mediaId } });
  const autoApproved = media?.moderation_status === 'approved' && !media.reviewed_by;
  if (!media || media.is_deleted || (media.moderation_status !== 'pending_review' && !autoApproved)) throw notFound();
  await prisma.$transaction(async (tx) => {
    await tx.tbl_profile_media.update({
      where: { media_id: mediaId },
      data: {
        moderation_status: approve ? 'approved' : 'rejected',
        rejection_reason: approve ? null : reasonCode,
        reviewed_by: admin.admin_id,
        reviewed_at: new Date(),
      },
    });
    await audit(
      {
        actorType: 'admin',
        actorId: admin.admin_id,
        action: approve ? (autoApproved ? 'media.auto_approval_confirmed' : 'media.approved') : autoApproved ? 'media.taken_down' : 'media.rejected',
        objectType: 'media',
        objectId: mediaId,
        reason: reasonCode,
        metadata: { userId: media.user_id.toString(), autoApproved },
        req,
      },
      tx,
    );
  });
  // Rejected images are kept (never shown to members) so an appeal can be reviewed; the
  // retention job deletes them once the appeal window closes (SRS §8.2).
  await recomputeEligibility(media.user_id);
  if (approve && autoApproved) return; // already live; the member was not waiting on anything
  await notify(media.user_id, {
    category: 'account',
    title: approve ? 'Photo approved' : 'Photo not approved',
    body: approve ? 'Your photo is now visible on your profile.' : 'One of your photos could not be used. Open your profile to see why.',
    deepLink: 'zuneio://profile/photos',
  });
}
