import crypto from 'node:crypto';
import sharp from 'sharp';
import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { badRequest, conflict, notFound, tooMany } from '../../common/errors.js';
import { consume, peek, release } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { audit } from '../../common/audit.js';
import { storage, verificationProvider } from '../../providers/index.js';
import { notify } from '../notifications/notifications.service.js';
import { enqueue } from '../../jobs/queue.js';
import { decodeTemplate } from '../../providers/local/localVision.js';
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
/**
 * The live face scan (method face_scan): the app guides the member to look straight, then turn their
 * head to each side, and uploads one frame for each. The turns prove a live person; the straight frame
 * is matched to the profile photos.
 */
export const FACE_SCAN = {
  code: 'face_scan',
  label: 'Face scan',
  instruction: 'Look straight at the camera, then slowly turn your head to one side and then the other',
  icon: 'face',
};
const TURN_FRAMES = ['turn1', 'turn2'];
const poseOf = (code) => (code === FACE_SCAN.code ? FACE_SCAN : (POSES.find((p) => p.code === code) ?? null));
/** Storage key of a face scan's turned frame (raw upload; `.jpg` once processed). */
const turnKey = (selfieKey, frame) => `${selfieKey.replace(/\.jpg$/, '')}-${frame}`;

export const REJECTION_REASONS = {
  pose_mismatch: 'The pose in your selfie didn’t match the one we asked for.',
  face_not_visible: 'We couldn’t see your face clearly. Face the camera in good light, without sunglasses or a mask.',
  not_matching_photos: 'We couldn’t match your face to your profile photos. Make sure your photos clearly show you.',
  scan_incomplete: 'We couldn’t complete the face scan. Keep your face inside the oval and slowly turn your head to each side when asked.',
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
    // A scan still being checked can be replaced by a new one (it may be stuck or an older attempt).
    canStart: !verified,
  };
}

const latestFor = (userId) => prisma.tbl_user_verification.findFirst({ where: { user_id: userId }, orderBy: { verification_id: 'desc' } });

export async function memberStatus(user) {
  const fresh = await prisma.tbl_user_master.findUnique({ where: { user_id: user.user_id } });
  return verificationView(fresh, await latestFor(user.user_id));
}

/**
 * Step 1: a signed upload URL for the selfie and either a fresh pose (method photo_pose) or, for the
 * live face scan (method face_scan), two more URLs for the turned frames.
 */
export async function startVerification(user, { mimeType, sizeBytes, method = 'photo_pose' }, req) {
  const fresh = await prisma.tbl_user_master.findUnique({ where: { user_id: user.user_id } });
  if (fresh.photo_verified_at) throw conflict('VERIFY_ALREADY_VERIFIED', 'You’re already verified');
  // Photos still being checked or waiting for review count too, so new members can verify during onboarding
  // (right after uploading); the reviewer sees which photos aren't approved yet.
  const photos = await prisma.tbl_profile_media.count({ where: { user_id: user.user_id, is_deleted: false, moderation_status: { in: ['approved', 'pending_review', 'processing'] } } });
  if (!photos) throw badRequest('VERIFY_NEEDS_PHOTO', 'Add a profile photo that clearly shows you first. We compare your selfie with it.');
  if (!ALLOWED_MIME.includes(mimeType)) throw badRequest('VERIFY_INVALID_FILE', 'Use a JPEG, PNG, WebP or HEIC photo');
  if (sizeBytes > (await getSettings())['verification.max_bytes']) throw badRequest('VERIFY_INVALID_FILE', 'This photo is too large');
  const latest = await latestFor(user.user_id);
  const s = await getSettings();
  // Checked here so nobody takes a scan that can't be sent; counted only when a scan is sent (submit).
  const used = await peek(scanKey(user.user_id));
  if (used.count >= s['verification.attempts_per_day']) throw scanLimitReached(s['verification.attempts_per_day'], used.ttl);

  // Scanning again replaces a case still waiting for a decision: it is closed and its scan deleted.
  // (Decisions only apply to a case that is still pending, so a check finishing late changes nothing.)
  if (latest?.status === 'pending') {
    const closed = await prisma.tbl_user_verification.updateMany({
      where: { verification_id: latest.verification_id, status: 'pending' },
      data: { status: 'expired', selfie_key: null, evidence_deleted_at: new Date() },
    });
    if (closed.count) {
      await release(scanKey(user.user_id)); // its check never finished: that scan doesn't count
      await removeEvidence(latest);
      await audit({ actorType: 'user', actorId: user.user_id, action: 'verification.replaced', objectType: 'verification', objectId: latest.verification_id, req });
    }
  }

  // A different pose from the last attempt, chosen with a CSPRNG.
  const choices = POSES.filter((p) => p.code !== latest?.pose_code);
  const pose = method === 'face_scan' ? FACE_SCAN : choices[crypto.randomInt(choices.length)];
  const minutes = s['verification.challenge_minutes'];
  const key = `verification/${user.user_id}/${crypto.randomUUID()}`;
  // An earlier unfinished attempt is replaced.
  await expireAwaiting(user.user_id);
  const row = await prisma.tbl_user_verification.create({
    data: { user_id: user.user_id, method, pose_code: pose.code, selfie_key: key, challenge_expires_at: new Date(Date.now() + minutes * 60_000), provider: verificationProvider.name },
  });
  const upload = await storage.createUploadUrl({ key, mimeType, maxBytes: sizeBytes, ttlSeconds: minutes * 60 });
  if (method === 'face_scan') {
    const uploads = {};
    for (const frame of TURN_FRAMES) uploads[frame] = await storage.createUploadUrl({ key: turnKey(key, frame), mimeType, maxBytes: sizeBytes, ttlSeconds: minutes * 60 });
    await audit({ actorType: 'user', actorId: user.user_id, action: 'verification.started', objectType: 'verification', objectId: row.verification_id, metadata: { method }, req });
    return { ...verificationView(fresh, row), upload, uploads };
  }
  await audit({ actorType: 'user', actorId: user.user_id, action: 'verification.started', objectType: 'verification', objectId: row.verification_id, metadata: { pose: pose.code }, req });
  return { ...verificationView(fresh, row), upload };
}

async function removeEvidence(row) {
  if (row.selfie_key) {
    await storage.remove(row.selfie_key).catch((err) => logger.error({ err }, 'could not remove a verification selfie'));
    if (!row.selfie_key.endsWith('.jpg')) await storage.remove(`${row.selfie_key}.jpg`).catch(() => {});
    if (row.method === 'face_scan') {
      for (const frame of TURN_FRAMES) {
        const k = turnKey(row.selfie_key, frame);
        await storage.remove(k).catch(() => {});
        await storage.remove(`${k}.jpg`).catch(() => {});
      }
    }
  }
}

/** Decodes, upright-rotates and re-encodes an uploaded frame (drops EXIF/GPS); throws if unusable. */
async function normaliseFrame(input) {
  const meta = await sharp(input, { limitInputPixels: 40_000_000 }).metadata();
  if ((meta.width ?? 0) < 300 || (meta.height ?? 0) < 300) throw new Error('too small');
  return sharp(input, { limitInputPixels: 40_000_000 }).rotate().resize(1080, 1350, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
}

async function expireAwaiting(userId) {
  const rows = await prisma.tbl_user_verification.findMany({ where: { user_id: userId, status: 'awaiting_selfie' } });
  for (const r of rows) {
    await prisma.tbl_user_verification.update({ where: { verification_id: r.verification_id }, data: { status: 'expired', selfie_key: null, evidence_deleted_at: new Date() } });
    await removeEvidence(r);
  }
}

/** Step 2: the selfie is checked, stripped of metadata and queued for review. */
/**
 * Face scans a member may send in 24 hours (verification.attempts_per_day). Only sent scans count: one
 * cancelled on the phone, or lost because the check never finished, does not.
 */
const scanKey = (userId) => `verify-scan:${userId}`;

function scanLimitReached(limit, ttl) {
  const hours = Math.max(1, Math.ceil(ttl / 3600));
  return tooMany('VERIFY_RATE_LIMITED', `You’ve used today’s ${limit} face scans. You can scan again in ${hours === 1 ? 'about an hour' : `about ${hours} hours`}.`, ttl || 86_400);
}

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
    output = await normaliseFrame(input);
  } catch {
    await storage.remove(row.selfie_key).catch(() => {});
    throw badRequest('VERIFY_INVALID_FILE', 'We couldn’t use this photo. Take a clear selfie, at least 300 × 300 pixels.');
  }
  // A face scan also needs both turned frames.
  const turns = [];
  if (row.method === 'face_scan') {
    for (const frame of TURN_FRAMES) {
      let raw;
      try {
        raw = await storage.read(turnKey(row.selfie_key, frame));
      } catch {
        throw badRequest('VERIFY_NOT_UPLOADED', 'The face scan hasn’t finished uploading yet');
      }
      try {
        turns.push(await normaliseFrame(raw));
      } catch {
        throw badRequest('VERIFY_INVALID_FILE', 'We couldn’t use this face scan. Try again in good light.');
      }
    }
  }
  // The scan is complete and usable: this is when it counts towards the daily limit.
  const limit = (await getSettings())['verification.attempts_per_day'];
  try {
    await consume(scanKey(user.user_id), limit, 86_400, 'VERIFY_RATE_LIMITED');
  } catch (err) {
    if (err.status !== 429) throw err;
    await release(scanKey(user.user_id)); // a refused scan doesn't count either
    throw scanLimitReached(limit, (await peek(scanKey(user.user_id))).ttl);
  }
  const processedKey = `${row.selfie_key}.jpg`;
  await storage.write(processedKey, output);
  await storage.remove(row.selfie_key);
  for (const [i, frame] of TURN_FRAMES.entries()) {
    if (!turns[i]) continue;
    await storage.write(`${turnKey(row.selfie_key, frame)}.jpg`, turns[i]);
    await storage.remove(turnKey(row.selfie_key, frame)).catch(() => {});
  }
  const sent = await verificationProvider.submit({ verificationId: row.verification_id, userId: user.user_id, poseCode: row.pose_code, selfie: output });
  const updated = await prisma.tbl_user_verification.update({
    where: { verification_id: row.verification_id },
    data: { status: 'pending', selfie_key: processedKey, submitted_at: new Date(), provider_ref: sent.providerRef ?? null },
  });
  await audit({ actorType: 'user', actorId: user.user_id, action: 'verification.submitted', objectType: 'verification', objectId: row.verification_id, req });
  // The check takes a few seconds: it runs in the background and the app polls for the result.
  if (verificationProvider.compare) await enqueue('verification.autocheck', { verificationId: row.verification_id.toString() }, { jobId: `verify-${row.verification_id}`, detached: true });
  const fresh = await prisma.tbl_user_master.findUnique({ where: { user_id: user.user_id } });
  return verificationView(fresh, updated);
}

/** Staff decision. The selfie is deleted straight after; only the outcome and dates are kept. */
export async function decide(admin, verificationId, { decision, reason }, req) {
  if (decision === 'reject' && !REJECTION_REASONS[reason]) throw badRequest('VERIFY_INVALID_REASON', 'Choose a reason');
  // A staff approval keeps a face template too (taken from the selfie before it is deleted), so later
  // profile photos are checked against this person.
  if (decision === 'approve' && verificationProvider.template) await saveTemplateFromSelfie(verificationId);
  return applyDecision({ actorType: 'admin', adminId: admin.admin_id }, verificationId, { decision, reason }, req);
}

/**
 * The face template of a member's approved face scan (Float32Array), or null when they aren't verified.
 * Kept (as base64) in the approved verification's provider_ref until the badge is removed
 * (`forgetTemplates`) or the account is deleted. It is 128 numbers, not an image.
 */
export async function ownerTemplate(userId) {
  const user = await prisma.tbl_user_master.findUnique({ where: { user_id: userId }, select: { photo_verified_at: true } });
  if (!user?.photo_verified_at) return null;
  const v = await prisma.tbl_user_verification.findFirst({ where: { user_id: userId, status: 'approved' }, orderBy: { verification_id: 'desc' }, select: { provider_ref: true } });
  try {
    const t = JSON.parse(v?.provider_ref ?? 'null')?.template;
    return t ? decodeTemplate(t) : null;
  } catch {
    return null;
  }
}

/** With the badge goes the member's face template, as the app promises. The rest of what the check found stays. */
async function forgetTemplates(tx, userId) {
  const rows = await tx.tbl_user_verification.findMany({ where: { user_id: userId, provider_ref: { contains: '"template"' } }, select: { verification_id: true, provider_ref: true } });
  for (const r of rows) {
    let rest = null;
    try {
      const found = JSON.parse(r.provider_ref);
      delete found.template;
      rest = JSON.stringify(found);
    } catch {
      // Not readable: nothing in it can be kept.
    }
    await tx.tbl_user_verification.update({ where: { verification_id: r.verification_id }, data: { provider_ref: rest } });
  }
}

async function saveTemplateFromSelfie(verificationId) {
  const row = await prisma.tbl_user_verification.findUnique({ where: { verification_id: verificationId } });
  if (!row?.selfie_key || row.status !== 'pending') return;
  try {
    const template = await verificationProvider.template(await storage.read(row.selfie_key));
    if (!template) return;
    let ref = {};
    try {
      ref = JSON.parse(row.provider_ref ?? '{}') ?? {};
    } catch {
      ref = {};
    }
    await prisma.tbl_user_verification.update({ where: { verification_id: verificationId }, data: { provider_ref: JSON.stringify({ ...ref, template }) } });
  } catch (err) {
    logger.warn({ err: err.message, verificationId: String(verificationId) }, 'could not keep a face template from the selfie');
  }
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
    const turns = row.method === 'face_scan' ? await Promise.all(TURN_FRAMES.map((f) => storage.read(`${turnKey(row.selfie_key, f)}.jpg`))) : null;
    result = await verificationProvider.compare(await storage.read(row.selfie_key), photos.filter(Boolean), { turns });
  } catch (err) {
    logger.warn({ err: err.message, verificationId: String(verificationId) }, 'automatic selfie check failed; left for staff');
    result = { decision: 'review', reason: 'check_failed', error: String(err.message ?? err).slice(0, 200) };
  }
  await prisma.tbl_user_verification.updateMany({
    where: { verification_id: verificationId, status: 'pending' },
    data: { provider_ref: JSON.stringify({ ...result, at: new Date().toISOString() }) },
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
  // Now that we know their face: every live profile photo must show them.
  if (decision === 'approve') await enqueue('media.match_owner', { userId: row.user_id.toString() }, { jobId: `match-owner-${verificationId}` });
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
    await forgetTemplates(tx, userId);
    await audit({ actorType: 'admin', actorId: admin.admin_id, action: 'verification.revoked', objectType: 'user', objectId: userId, reason, req }, tx);
  });
  await notify(userId, { category: 'account', title: 'Photo verification removed', body: 'Your Photo verified badge was removed. You can verify again.', deepLink: 'zuneio://verification' });
}

/**
 * Staff action "Ask everyone to verify again" (e.g. after the face scan replaced the pose selfie): every
 * badge is removed (its case marked revoked, reason reverify), unfinished and waiting cases are closed and
 * their selfies deleted, and each affected member is asked to take the face scan. With the face scan
 * mandatory they are hidden from Discover until they do. Returns the counts; one audit entry.
 */
export async function requireReverification(admin, req) {
  const now = new Date();
  const verified = await prisma.tbl_user_master.findMany({ where: { photo_verified_at: { not: null }, is_deleted: false }, select: { user_id: true } });
  const open = await prisma.tbl_user_verification.findMany({ where: { status: { in: ['pending', 'awaiting_selfie'] } } });

  for (const { user_id } of verified) {
    await prisma.$transaction(async (tx) => {
      await tx.tbl_user_master.update({ where: { user_id }, data: { photo_verified_at: null } });
      const last = await tx.tbl_user_verification.findFirst({ where: { user_id, status: 'approved' }, orderBy: { verification_id: 'desc' } });
      if (last) await tx.tbl_user_verification.update({ where: { verification_id: last.verification_id }, data: { status: 'revoked', decision_reason: 'reverify' } });
      await forgetTemplates(tx, user_id);
    });
  }
  for (const row of open) {
    const { count } = await prisma.tbl_user_verification.updateMany({
      where: { verification_id: row.verification_id, status: row.status },
      data: { status: 'expired', selfie_key: null, evidence_deleted_at: now },
    });
    if (count) await removeEvidence(row);
  }

  const members = new Set([...verified.map((u) => u.user_id), ...open.map((r) => r.user_id)].map(String));
  for (const id of members) {
    await notify(BigInt(id), {
      category: 'account',
      title: 'Please verify again',
      body: 'We’ve upgraded photo verification. Take the quick face scan to get your Photo verified badge back.',
      deepLink: 'zuneio://verification',
    }).catch((err) => logger.error({ err, userId: id }, 'could not send the verify-again notice'));
  }
  const result = { badgesRemoved: verified.length, casesClosed: open.length, membersNotified: members.size };
  await audit({ actorType: 'admin', actorId: admin.admin_id, action: 'verification.reverify_all', objectType: 'verification', metadata: result, req });
  return result;
}

/**
 * Scheduled: ends attempts nobody finished, deletes any selfie that outlived its decision and, with
 * the automatic check, decides submitted selfies it has not decided yet (photos were still processing,
 * or the check failed).
 */
export async function verificationSweep(now = new Date()) {
  if (verificationProvider.compare) {
    const waiting = await prisma.tbl_user_verification.findMany({
      where: { status: 'pending', provider: verificationProvider.name, submitted_at: { lt: new Date(now.getTime() - 30_000) } },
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
