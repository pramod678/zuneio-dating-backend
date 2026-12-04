import crypto from 'node:crypto';
import sharp from 'sharp';
import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { badRequest, conflict, notFound } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { audit } from '../../common/audit.js';
import { storage, verificationProvider } from '../../providers/index.js';
import { notify } from '../notifications/notifications.service.js';
import { enqueue } from '../../jobs/queue.js';
import { ALLOWED_MIME } from '../media/media.routes.js';

/**
 * Photo verification (FR-PROF-09). The member takes a selfie copying a pose chosen at random, so an
 * old photo can't be reused; a reviewer compares it with their approved profile photos. The badge
 * says only that the selfie matched the photos when reviewed. It is not an identity or safety check.
 * Selfies are deleted as soon as a decision is made (SRS retention).
 */

export const POSES = [
  { code: 'thumbs_up', label: 'Thumbs up', instruction: 'Hold a thumbs up next to your face', icon: 'thumb_up' },
  { code: 'peace_sign', label: 'Peace sign', instruction: 'Make a peace sign next to your face', icon: 'peace' },
  { code: 'hand_on_head', label: 'Hand on head', instruction: 'Put one hand flat on top of your head', icon: 'hand_head' },
  { code: 'touch_ear', label: 'Touch your ear', instruction: 'Touch your left ear with your right hand', icon: 'ear' },
  { code: 'wave', label: 'Wave', instruction: 'Hold up an open hand, palm facing the camera', icon: 'wave' },
  { code: 'point_up', label: 'Point up', instruction: 'Point at the ceiling with one finger', icon: 'point_up' },
];
const poseOf = (code) => POSES.find((p) => p.code === code) ?? null;

export const REJECTION_REASONS = {
  pose_mismatch: 'The pose in your selfie didn’t match the one we asked for.',
  face_not_visible: 'We couldn’t see your face clearly. Face the camera in good light, without sunglasses or a mask.',
  not_matching_photos: 'We couldn’t match your selfie to your profile photos. Make sure your photos clearly show you.',
  image_quality: 'The selfie was too dark or blurry to review.',
  other: 'We couldn’t verify this selfie. You can try again.',
};

export function verificationView(user, latest) {
  const verified = Boolean(user.photo_verified_at);
  const base = { verified, verifiedAt: user.photo_verified_at ?? null, status: latest?.status ?? null };
  if (!latest) return { ...base, canStart: !verified };
  const pose = poseOf(latest.pose_code);
  return {
    ...base,
    verificationId: latest.verification_id.toString(),
    pose: latest.status === 'awaiting_selfie' ? pose : null,
    challengeExpiresAt: latest.status === 'awaiting_selfie' ? latest.challenge_expires_at : null,
    submittedAt: latest.submitted_at,
    decidedAt: latest.decided_at,
    reason: latest.status === 'rejected' ? (REJECTION_REASONS[latest.decision_reason] ?? REJECTION_REASONS.other) : null,
    canStart: !verified && latest.status !== 'pending',
  };
}

const latestFor = (userId) => prisma.tbl_user_verification.findFirst({ where: { user_id: userId }, orderBy: { verification_id: 'desc' } });

export async function memberStatus(user) {
  const fresh = await prisma.tbl_user_master.findUnique({ where: { user_id: user.user_id } });
  return verificationView(fresh, await latestFor(user.user_id));
}

/** Step 1: a fresh pose and a signed URL for the selfie. */
export async function startVerification(user, { mimeType, sizeBytes }, req) {
  const fresh = await prisma.tbl_user_master.findUnique({ where: { user_id: user.user_id } });
  if (fresh.photo_verified_at) throw conflict('VERIFY_ALREADY_VERIFIED', 'You’re already verified');
  // Photos still being checked or waiting for review count too, so new members can verify during onboarding
  // (right after uploading); the reviewer sees which photos aren't approved yet.
  const photos = await prisma.tbl_profile_media.count({ where: { user_id: user.user_id, is_deleted: false, moderation_status: { in: ['approved', 'pending_review', 'processing'] } } });
  if (!photos) throw badRequest('VERIFY_NEEDS_PHOTO', 'Add a profile photo that clearly shows you first. We compare your selfie with it.');
  if (!ALLOWED_MIME.includes(mimeType)) throw badRequest('VERIFY_INVALID_FILE', 'Use a JPEG, PNG, WebP or HEIC photo');
  if (sizeBytes > (await getSettings())['verification.max_bytes']) throw badRequest('VERIFY_INVALID_FILE', 'This photo is too large');
  const latest = await latestFor(user.user_id);
  if (latest?.status === 'pending') throw conflict('VERIFY_IN_REVIEW', 'Your selfie is already being reviewed');

  const s = await getSettings();
  await consume(`verify:${user.user_id}`, s['verification.attempts_per_day'], 86_400, 'VERIFY_RATE_LIMITED', 'You’ve tried a few times today. Try again tomorrow.');

  // A different pose from the last attempt, chosen with a CSPRNG.
  const choices = POSES.filter((p) => p.code !== latest?.pose_code);
  const pose = choices[crypto.randomInt(choices.length)];
  const minutes = s['verification.challenge_minutes'];
  const key = `verification/${user.user_id}/${crypto.randomUUID()}`;
  // An earlier unfinished attempt is replaced.
  await expireAwaiting(user.user_id);
  const row = await prisma.tbl_user_verification.create({
    data: { user_id: user.user_id, pose_code: pose.code, selfie_key: key, challenge_expires_at: new Date(Date.now() + minutes * 60_000), provider: verificationProvider.name },
  });
  const upload = await storage.createUploadUrl({ key, mimeType, maxBytes: sizeBytes, ttlSeconds: minutes * 60 });
  await audit({ actorType: 'user', actorId: user.user_id, action: 'verification.started', objectType: 'verification', objectId: row.verification_id, metadata: { pose: pose.code }, req });
  return { ...verificationView(fresh, row), upload };
}

async function removeEvidence(row) {
  if (row.selfie_key) {
    await storage.remove(row.selfie_key).catch((err) => logger.error({ err }, 'could not remove a verification selfie'));
    if (!row.selfie_key.endsWith('.jpg')) await storage.remove(`${row.selfie_key}.jpg`).catch(() => {});
  }
}

async function expireAwaiting(userId) {
  const rows = await prisma.tbl_user_verification.findMany({ where: { user_id: userId, status: 'awaiting_selfie' } });
  for (const r of rows) {
    await prisma.tbl_user_verification.update({ where: { verification_id: r.verification_id }, data: { status: 'expired', selfie_key: null, evidence_deleted_at: new Date() } });
    await removeEvidence(r);
  }
}

/** Step 2: the selfie is checked, stripped of metadata and queued for review. */
export async function submitSelfie(user, verificationId, req) {
  const row = await prisma.tbl_user_verification.findFirst({ where: { verification_id: verificationId, user_id: user.user_id } });
  if (!row) throw notFound();
  if (row.status !== 'awaiting_selfie') throw conflict('VERIFY_NOT_AWAITING', 'This attempt has finished. Start again.');
  if (row.challenge_expires_at <= new Date()) {
    await expireAwaiting(user.user_id);
    throw badRequest('VERIFY_CHALLENGE_EXPIRED', 'That took too long. Start again for a new pose.');
  }
  let input;
  try {
    input = await storage.read(row.selfie_key);
  } catch {
    throw badRequest('VERIFY_NOT_UPLOADED', 'Upload has not finished yet');
  }
  let output;
  try {
    const meta = await sharp(input, { limitInputPixels: 40_000_000 }).metadata();
    if ((meta.width ?? 0) < 300 || (meta.height ?? 0) < 300) throw new Error('too small');
    output = await sharp(input, { limitInputPixels: 40_000_000 }).rotate().resize(1080, 1350, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
  } catch {
    await storage.remove(row.selfie_key).catch(() => {});
    throw badRequest('VERIFY_INVALID_FILE', 'We couldn’t use this photo. Take a clear selfie, at least 300 × 300 pixels.');
  }
  const processedKey = `${row.selfie_key}.jpg`;
  await storage.write(processedKey, output);
  await storage.remove(row.selfie_key);
  const sent = await verificationProvider.submit({ verificationId: row.verification_id, userId: user.user_id, poseCode: row.pose_code, selfie: output });
  const updated = await prisma.tbl_user_verification.update({
    where: { verification_id: row.verification_id },
    data: { status: 'pending', selfie_key: processedKey, submitted_at: new Date(), provider_ref: sent.providerRef ?? null },
  });
  await audit({ actorType: 'user', actorId: user.user_id, action: 'verification.submitted', objectType: 'verification', objectId: row.verification_id, req });
  if (verificationProvider.compare) await enqueue('verification.autocheck', { verificationId: row.verification_id.toString() }, { jobId: `verify-${row.verification_id}` });
  const fresh = await prisma.tbl_user_master.findUnique({ where: { user_id: user.user_id } });
  return verificationView(fresh, updated);
}

/** Staff decision. The selfie is deleted straight after; only the outcome and dates are kept. */
export async function decide(admin, verificationId, { decision, reason }, req) {
  if (decision === 'reject' && !REJECTION_REASONS[reason]) throw badRequest('VERIFY_INVALID_REASON', 'Choose a reason');
  return applyDecision({ actorType: 'admin', adminId: admin.admin_id }, verificationId, { decision, reason }, req);
}

/**
 * Automatic check (VERIFICATION_PROVIDER=local): compares the selfie with the member's approved
 * profile photos and decides the case as a staff decision would: a clear match is approved, anything
 * else is rejected with a reason the member sees (they can try again). What the check found is kept in
 * provider_ref (JSON). If the check itself fails, the case stays pending for staff.
 */
export async function autoCheckVerification(verificationId) {
  if (!verificationProvider.compare) return;
  const row = await prisma.tbl_user_verification.findUnique({ where: { verification_id: verificationId } });
  if (!row || row.status !== 'pending' || !row.selfie_key) return;
  // A member verifying during onboarding may submit before their photos finish processing: wait for
  // them rather than reject for "no photo to compare". The verification sweep retries the case.
  const processing = await prisma.tbl_profile_media.count({ where: { user_id: row.user_id, is_deleted: false, moderation_status: 'processing' } });
  if (processing) return;
  const media = await prisma.tbl_profile_media.findMany({
    where: { user_id: row.user_id, is_deleted: false, moderation_status: 'approved', public_key: { not: null } },
    orderBy: { display_order: 'asc' },
    take: 6,
    select: { public_key: true },
  });
  let result;
  try {
    const photos = [];
    for (const m of media) photos.push(await storage.read(m.public_key).catch(() => null));
    result = await verificationProvider.compare(await storage.read(row.selfie_key), photos.filter(Boolean));
  } catch (err) {
    logger.warn({ err: err.message, verificationId: String(verificationId) }, 'automatic selfie check failed; left for staff');
    result = { decision: 'review', reason: 'check_failed', error: String(err.message ?? err).slice(0, 200) };
  }
  await prisma.tbl_user_verification.updateMany({
    where: { verification_id: verificationId, status: 'pending' },
    data: { provider_ref: JSON.stringify({ ...result, at: new Date().toISOString() }).slice(0, 1000) },
  });
  if (result.decision !== 'approve' && result.decision !== 'reject') return;
  try {
    await applyDecision({ actorType: 'system' }, verificationId, { decision: result.decision, reason: result.rejectReason ?? 'not_matching_photos' });
  } catch (err) {
    if (err.code !== 'VERIFY_ALREADY_DECIDED') throw err; // staff decided meanwhile
  }
}

async function applyDecision(actor, verificationId, { decision, reason }, req) {
  const now = new Date();
  const row = await prisma.$transaction(async (tx) => {
    const claimed = await tx.tbl_user_verification.updateMany({
      where: { verification_id: verificationId, status: 'pending' },
      data: { status: decision === 'approve' ? 'approved' : 'rejected', decided_at: now, decided_by: actor.adminId ?? null, decision_reason: decision === 'reject' ? reason : null },
    });
    if (!claimed.count) throw conflict('VERIFY_ALREADY_DECIDED', 'This case has already been decided');
    const r = await tx.tbl_user_verification.findUnique({ where: { verification_id: verificationId } });
    if (decision === 'approve') await tx.tbl_user_master.update({ where: { user_id: r.user_id }, data: { photo_verified_at: now } });
    await audit(
      {
        actorType: actor.actorType,
        actorId: actor.adminId ?? null,
        action: `verification.${decision === 'approve' ? 'approved' : 'rejected'}`,
        objectType: 'verification',
        objectId: verificationId,
        metadata: { userId: r.user_id.toString(), reason: reason ?? null, ...(actor.actorType === 'system' && { automatic: true }) },
        req,
      },
      tx,
    );
    return r;
  });
  await removeEvidence(row);
  await prisma.tbl_user_verification.update({ where: { verification_id: verificationId }, data: { selfie_key: null, evidence_deleted_at: new Date() } });
  await notify(
    row.user_id,
    decision === 'approve'
      ? { category: 'account', title: 'You’re photo verified', body: 'Your profile now shows the Photo verified badge.', deepLink: 'zuneio://verification' }
      : { category: 'account', title: 'Verification not approved', body: 'Open Zuneio to see why and try again.', deepLink: 'zuneio://verification' },
  );
  return row;
}

/** Removes the badge, e.g. after a report that the photos are of someone else. */
export async function revokeBadge(admin, userId, reason, req) {
  const user = await prisma.tbl_user_master.findUnique({ where: { user_id: userId } });
  if (!user) throw notFound();
  if (!user.photo_verified_at) throw conflict('VERIFY_NOT_VERIFIED', 'This member isn’t verified');
  await prisma.$transaction(async (tx) => {
    await tx.tbl_user_master.update({ where: { user_id: userId }, data: { photo_verified_at: null } });
    const last = await tx.tbl_user_verification.findFirst({ where: { user_id: userId, status: 'approved' }, orderBy: { verification_id: 'desc' } });
    if (last) await tx.tbl_user_verification.update({ where: { verification_id: last.verification_id }, data: { status: 'revoked', decision_reason: 'revoked' } });
    await audit({ actorType: 'admin', actorId: admin.admin_id, action: 'verification.revoked', objectType: 'user', objectId: userId, reason, req }, tx);
  });
  await notify(userId, { category: 'account', title: 'Photo verification removed', body: 'Your Photo verified badge was removed. You can verify again.', deepLink: 'zuneio://verification' });
}

/**
 * Scheduled: ends attempts nobody finished, deletes any selfie that outlived its decision and, with
 * the automatic check, decides submitted selfies it has not decided yet (photos were still processing,
 * or the check failed).
 */
export async function verificationSweep(now = new Date()) {
  if (verificationProvider.compare) {
    const waiting = await prisma.tbl_user_verification.findMany({
      where: { status: 'pending', provider: verificationProvider.name, submitted_at: { lt: new Date(now.getTime() - 60_000) } },
      select: { verification_id: true },
      orderBy: { verification_id: 'asc' },
      take: 50,
    });
    for (const { verification_id } of waiting) {
      await autoCheckVerification(verification_id).catch((err) => logger.error({ err, verificationId: String(verification_id) }, 'automatic selfie check failed'));
    }
  }
  const stale = await prisma.tbl_user_verification.findMany({
    where: { OR: [{ status: 'awaiting_selfie', challenge_expires_at: { lt: now } }, { status: { in: ['approved', 'rejected', 'expired', 'revoked'] }, selfie_key: { not: null } }] },
    take: 500,
  });
  for (const r of stale) {
    await removeEvidence(r);
    await prisma.tbl_user_verification.update({
      where: { verification_id: r.verification_id },
      data: { status: r.status === 'awaiting_selfie' ? 'expired' : r.status, selfie_key: null, evidence_deleted_at: now },
    });
  }
  return stale.length;
}
