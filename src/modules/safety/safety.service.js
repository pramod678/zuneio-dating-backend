import crypto from 'node:crypto';
import { prisma, canonicalPair } from '../../common/prisma.js';
import { storage } from '../../providers/index.js';
import { badRequest, notFound } from '../../common/errors.js';
import { referenceCode, sealText } from '../../common/crypto.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { env } from '../../config/env.js';
import { audit } from '../../common/audit.js';
import { restrictionOf } from '../../middleware/auth.js';
import { appealEligibility, memberAppealView } from '../appeals/appeals.service.js';
import { decryptBody } from '../chat/message.codec.js';
import { announceClosed } from '../chat/chat.events.js';
import { callEvidence } from '../calls/calls.service.js';
import { sharedEvidence } from '../pair/pair.service.js';
import { afterBlock } from '../groups/groups.service.js';
import { groupEvidence } from '../groups/groupMessages.service.js';
import { isStoryReply, isVideo, VIDEO_TEXT } from '../chat/chat.cards.js';
import { storyEvidence } from '../stories/stories.service.js';
import { commentEvidence, postEvidence } from '../community/posts.service.js';

/** Proposed review targets per priority (SRS §3.5 "Suggested moderation service levels"). */
const SLA_HOURS = { 0: 0, 1: 4, 2: 24, 3: 72 };
export const OPEN_CASE_STATUSES = ['open', 'in_review', 'escalated'];

export const dueAtFor = (priority, from = new Date()) => new Date(from.getTime() + (SLA_HOURS[priority] ?? 24) * 3_600_000);

/** FR-SAFE-02: immediate mutual invisibility; existing match and conversation close. */
export async function blockUser(blockerId, blockedId) {
  if (blockerId === blockedId) throw badRequest('SAFE_CANNOT_BLOCK_SELF', 'You cannot block yourself');
  const target = await prisma.tbl_user_master.findUnique({ where: { user_id: blockedId }, select: { user_id: true } });
  if (!target) throw notFound();

  const [low, high] = canonicalPair(blockerId, blockedId);
  const match = await prisma.$transaction(async (tx) => {
    await tx.tbl_user_block.upsert({
      where: { blocker_user_id_blocked_user_id: { blocker_user_id: blockerId, blocked_user_id: blockedId } },
      create: { blocker_user_id: blockerId, blocked_user_id: blockedId },
      update: {},
    });
    const existing = await tx.tbl_match_master.findUnique({ where: { user_low_id_user_high_id: { user_low_id: low, user_high_id: high } } });
    if (existing && existing.status !== 'blocked') {
      await tx.tbl_match_master.update({ where: { match_id: existing.match_id }, data: { status: 'blocked', unmatched_at: new Date(), unmatched_by: blockerId } });
      await tx.tbl_conversation.updateMany({ where: { match_id: existing.match_id }, data: { is_open: false, closed_at: new Date() } });
    }
    await audit({ actorType: 'user', actorId: blockerId, action: 'user.blocked', objectType: 'user', objectId: blockedId }, tx);
    return existing;
  });
  if (match) await announceClosed(match.match_id);
  await afterBlock(blockerId, blockedId);
  return { blocked: true };
}

export async function unblockUser(blockerId, blockedId) {
  const r = await prisma.tbl_user_block.deleteMany({ where: { blocker_user_id: blockerId, blocked_user_id: blockedId } });
  if (!r.count) throw notFound();
  await audit({ actorType: 'user', actorId: blockerId, action: 'user.unblocked', objectType: 'user', objectId: blockedId });
  // The previous match stays closed: unblocking never silently re-opens contact.
  return { unblocked: true };
}

/** Associated data for report evidence: the copy only decrypts for its own report. */
export const evidenceContext = (reference) => `report-evidence:${reference}`;

/**
 * Reported messages are copied, encrypted, into the report as moderation evidence (SRS §8.2),
 * with up to four earlier messages for context. The message must be from the reported member
 * in a conversation the reporter belongs to, open or closed (members often report after blocking).
 */
async function messageEvidence(reporterId, reportedId, messageRef) {
  if (!/^\d{1,19}$/.test(messageRef ?? '')) throw badRequest('SAFE_INVALID_CONTENT', 'Choose the message to report');
  const message = await prisma.tbl_message.findFirst({
    where: {
      message_id: BigInt(messageRef),
      sender_user_id: reportedId,
      conversation: { match: { OR: [{ user_low_id: reporterId }, { user_high_id: reporterId }] } },
    },
    include: { attachment: true },
  });
  if (!message) throw notFound();
  const earlier = await prisma.tbl_message.findMany({
    where: { conversation_id: message.conversation_id, message_id: { lt: message.message_id } },
    orderBy: { message_id: 'desc' },
    take: 4,
    include: { attachment: true },
  });
  // A reported photo, voice note or video is copied for moderators, so it survives the sender deleting it.
  const media = await evidenceMedia(isVideo(message) ? { kind: 'video', status: 'ready', storage_key: message.gif.video.key, mime_type: 'video/mp4' } : message.attachment);
  return [...earlier.reverse(), message].map((m) => ({
    messageId: m.message_id.toString(),
    from: m.sender_user_id === reportedId ? 'reported' : 'reporter',
    reported: m.message_id === message.message_id,
    sentAt: m.created_date.toISOString(),
    text: evidenceText(m),
    ...(m.message_id === message.message_id && media ? { media } : {}),
  }));
}

function evidenceText(m) {
  if (isVideo(m)) return `[${VIDEO_TEXT}]`;
  const text = decryptBody(m) || null;
  if (isStoryReply(m)) return `[Answer to a story] ${text ?? ''}`.trim();
  switch (m.kind) {
    case 'photo':
      return text ? `[Photo] ${text}` : '[Photo]';
    case 'voice':
      return '[Voice message]';
    case 'gif':
      return `[GIF] ${m.gif?.title || m.gif?.id || ''}`.trim();
    default:
      return text;
  }
}

async function evidenceMedia(att) {
  if (!att?.storage_key || att.status !== 'ready') return null;
  const key = `evidence/${crypto.randomUUID()}${{ photo: '.jpg', voice: '.m4a', video: '.mp4' }[att.kind]}`;
  try {
    await storage.write(key, await storage.read(att.storage_key));
  } catch {
    return null;
  }
  return { kind: att.kind, key, mimeType: att.mime_type };
}

/**
 * FR-SAFE-01/06: creates a report with a reference ID and routes it to the moderation
 * queue. Reports against a subject with an open case are merged into that case, and a
 * reporter's duplicate reports about the same thing are de-duplicated (SRS §7.2).
 */
export async function createReport(reporterId, input, idempotencyKey) {
  const s = await getSettings();
  const reportedId = input.reportedUserId;
  if (reporterId === reportedId) throw badRequest('SAFE_CANNOT_REPORT_SELF', 'You cannot report yourself');

  if (idempotencyKey) {
    const prior = await prisma.tbl_user_report.findUnique({
      where: { reporter_user_id_idempotency_key: { reporter_user_id: reporterId, idempotency_key: idempotencyKey } },
    });
    if (prior) return { referenceCode: prior.reference_code, merged: false, duplicate: true };
  }

  const reason = await prisma.tbl_report_reason_master.findFirst({ where: { reason_code: input.reasonCode, is_activated: true, is_deleted: false } });
  if (!reason) throw badRequest('SAFE_INVALID_REASON', 'Choose a reason for your report');
  const target = await prisma.tbl_user_master.findUnique({ where: { user_id: reportedId }, select: { user_id: true } });
  if (!target) throw notFound();
  const evidence =
    input.contentType === 'message'
      ? await messageEvidence(reporterId, reportedId, input.contentRef)
      : input.contentType === 'call'
        ? await callEvidence(reporterId, reportedId, input.contentRef)
        : input.contentType === 'shared'
          ? await sharedEvidence(reporterId, reportedId, input.contentRef)
          : input.contentType === 'group'
            ? await groupEvidence(reporterId, reportedId, input.contentRef)
            : input.contentType === 'story'
              ? await storyEvidence(reporterId, reportedId, input.contentRef)
              : input.contentType === 'post'
                ? await postEvidence(reporterId, reportedId, input.contentRef)
                : input.contentType === 'comment'
                  ? await commentEvidence(reporterId, reportedId, input.contentRef)
                  : null;

  // Another message, photo or story by the same member is new evidence, so it joins the open case.
  const duplicate = await prisma.tbl_user_report.findFirst({
    where: {
      reporter_user_id: reporterId,
      reported_user_id: reportedId,
      case: { status: { in: OPEN_CASE_STATUSES } },
      ...(evidence ? { content_type: input.contentType, content_ref: input.contentRef } : {}),
    },
    orderBy: { report_id: 'desc' },
  });
  if (duplicate) return { referenceCode: duplicate.reference_code, merged: true, duplicate: true };

  await consume(`reports:${reporterId}`, s['reports.daily_cap'], 86_400, 'SAFE_REPORT_LIMIT', 'You have sent many reports today. Our team is reviewing them.');

  const result = await prisma.$transaction(async (tx) => {
    // Serialize case creation per subject so concurrent reports merge into one case.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_002}::int, ${Number(reportedId % 2147483647n)}::int)`;
    let kase = await tx.tbl_moderation_case.findFirst({
      where: { subject_user_id: reportedId, status: { in: OPEN_CASE_STATUSES } },
      orderBy: { priority: 'asc' },
    });
    if (!kase) {
      kase = await tx.tbl_moderation_case.create({
        data: {
          subject_user_id: reportedId,
          case_type: reason.case_type,
          priority: reason.priority,
          status: reason.priority === 0 ? 'escalated' : 'open',
          due_at: dueAtFor(reason.priority),
        },
      });
    } else if (reason.priority < kase.priority) {
      // A more serious report raises the whole case's priority and tightens its deadline.
      kase = await tx.tbl_moderation_case.update({
        where: { case_id: kase.case_id },
        data: {
          priority: reason.priority,
          case_type: reason.case_type,
          due_at: dueAtFor(reason.priority),
          ...(reason.priority === 0 ? { status: 'escalated' } : {}),
        },
      });
    }
    const reference = referenceCode('ZR');
    const report = await tx.tbl_user_report.create({
      data: {
        reference_code: reference,
        evidence_enc: evidence ? sealText(JSON.stringify(evidence), evidenceContext(reference)) : null,
        reporter_user_id: reporterId,
        reported_user_id: reportedId,
        content_type: input.contentType,
        content_ref: input.contentRef ?? null,
        reason_code: reason.reason_code,
        details: input.details ?? null,
        case_id: kase.case_id,
        idempotency_key: idempotencyKey ?? null,
      },
    });
    await audit(
      { actorType: 'user', actorId: reporterId, action: 'report.submitted', objectType: 'moderation_case', objectId: kase.case_id, metadata: { reason: reason.reason_code } },
      tx,
    );
    return report;
  });

  if (input.alsoBlock) await blockUser(reporterId, reportedId);
  return { referenceCode: result.reference_code, merged: false, duplicate: false };
}

export async function safetyStatus(user) {
  const now = new Date();
  const actions = await prisma.tbl_enforcement_action.findMany({
    where: {
      user_id: user.user_id,
      approval_status: 'approved',
      revoked_at: null,
      OR: [{ ends_at: null }, { ends_at: { gt: now } }],
    },
    include: { appeal: true },
    orderBy: { created_date: 'desc' },
    take: 20,
  });
  const windowDays = (await getSettings())['appeals.window_days'];
  const reasons = await prisma.tbl_report_reason_master.findMany({ where: { reason_code: { in: actions.map((a) => a.reason_code) } } });
  const label = new Map(reasons.map((r) => [r.reason_code, r.label]));
  return {
    restriction: restrictionOf(user, now),
    restrictedUntil: user.restricted_until,
    suspendedUntil: user.suspended_until,
    actions: actions
      .filter((a) => a.action_type !== 'warning' || now - a.created_date < 30 * 86_400_000)
      .map((a) => ({
        id: a.action_id.toString(),
        type: a.action_type,
        reason: label.get(a.reason_code) ?? a.reason_code,
        startsAt: a.starts_at,
        endsAt: a.ends_at,
        appealable: appealEligibility(a, windowDays, now) === 'eligible',
        appeal: a.appeal ? memberAppealView(a.appeal) : null,
      })),
    emergencyNumber: env.EMERGENCY_NUMBER,
  };
}
