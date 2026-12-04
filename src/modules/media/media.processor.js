import crypto from 'node:crypto';
import sharp from 'sharp';
import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { moderationProvider, storage } from '../../providers/index.js';
import { recomputeEligibility } from '../profiles/profile.helpers.js';
import { getSettings } from '../../common/settings.js';
import { notify } from '../notifications/notifications.service.js';

const ACCEPTED_FORMATS = new Set(['jpeg', 'png', 'webp', 'heif']);
const MAX_PIXELS = 40_000_000;

/**
 * SRS §5.3 steps 3–5. Idempotent: re-running for an already-processed item is a no-op.
 * Decoding and re-encoding through sharp validates the real file type (not the declared
 * one) and drops EXIF/GPS metadata, because sharp writes no metadata unless asked to.
 * A malware-scanning provider hook belongs before decode once a scanner is chosen.
 */
export async function processMedia(mediaId) {
  const media = await prisma.tbl_profile_media.findUnique({ where: { media_id: mediaId } });
  if (!media || media.is_deleted || media.moderation_status !== 'processing') return;

  const reject = async (reason, autoCheckResult = reason) => {
    await prisma.tbl_profile_media.update({
      where: { media_id: mediaId },
      data: { moderation_status: 'rejected', rejection_reason: reason, auto_check_result: autoCheckResult },
    });
    await storage.remove(media.quarantine_key);
    await notify(media.user_id, {
      category: 'account',
      title: 'Photo not approved',
      body: 'One of your photos could not be used. Open your profile to see why.',
      deepLink: 'zuneio://profile/photos',
    });
    await recomputeEligibility(media.user_id);
  };

  let input;
  try {
    input = await storage.read(media.quarantine_key);
  } catch {
    return reject('file_missing');
  }

  let meta;
  try {
    meta = await sharp(input, { limitInputPixels: MAX_PIXELS }).metadata();
  } catch {
    return reject('invalid_file');
  }
  if (!ACCEPTED_FORMATS.has(meta.format)) return reject('unsupported_format');
  if ((meta.width ?? 0) < 200 || (meta.height ?? 0) < 200) return reject('too_small');

  const { data: output, info } = await sharp(input, { limitInputPixels: MAX_PIXELS })
    .rotate() // apply EXIF orientation before the metadata is discarded
    .resize(1440, 1800, { fit: 'inside', withoutEnlargement: true }) // full-screen sharp on 3x phones
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });

  // The content check never approves on its own failure: an error means "a person decides".
  let check;
  try {
    check = await moderationProvider.checkImage(output);
  } catch (err) {
    logger.warn({ err: err.message, mediaId: String(mediaId) }, 'photo content check failed; sending to staff review');
    check = { decision: 'review', labels: { error: String(err.message ?? err).slice(0, 200) } };
  }
  if (check.decision === 'reject') return reject('content_policy', autoCheck(check, 'rejected'));
  const decision = await autoDecision(check);

  const publicKey = `media/${media.user_id}/${crypto.randomUUID()}.jpg`;
  await storage.write(publicKey, output);
  await storage.remove(media.quarantine_key);

  await prisma.tbl_profile_media.update({
    where: { media_id: mediaId },
    data: {
      public_key: publicKey,
      width: info.width,
      height: info.height,
      size_bytes: output.length,
      mime_type: 'image/jpeg',
      moderation_status: decision,
      auto_check_result: autoCheck(check, decision),
    },
  });
  logger.info({ mediaId: String(mediaId), check: check.decision, decision }, 'media processed');
  await recomputeEligibility(media.user_id);
}

/**
 * approved or pending_review, from the content check and the runtime setting media.auto_approve_mode
 * (0 off, 1 after a clean content check, 2 after the file checks alone).
 */
async function autoDecision(check) {
  const mode = Number((await getSettings())['media.auto_approve_mode'] ?? 1);
  if (mode === 2) return 'approved';
  if (mode === 1 && check.decision === 'approve') return 'approved';
  return 'pending_review';
}

/** What the automatic check found, kept with the photo for staff (JSON text). */
const autoCheck = (check, outcome) =>
  JSON.stringify({ provider: moderationProvider.name ?? 'unknown', check: check.decision, outcome, labels: check.labels ?? {}, at: new Date().toISOString() }).slice(0, 2000);

/**
 * Runs the content check again on a photo waiting for review because the check failed (Vision was
 * off, unbilled or unreachable). A clean result applies media.auto_approve_mode; a clear breach
 * rejects it (kept for appeal, as a staff rejection is); otherwise it stays for staff.
 * Returns the new status, or null when the photo is not eligible.
 */
export async function recheckMedia(mediaId) {
  const media = await prisma.tbl_profile_media.findUnique({ where: { media_id: mediaId } });
  if (!media || media.is_deleted || media.moderation_status !== 'pending_review' || !media.public_key) return null;
  let check;
  try {
    check = await moderationProvider.checkImage(await storage.read(media.public_key));
  } catch (err) {
    check = { decision: 'review', labels: { error: String(err.message ?? err).slice(0, 200) } };
  }
  const status = check.decision === 'reject' ? 'rejected' : await autoDecision(check);
  const { count } = await prisma.tbl_profile_media.updateMany({
    where: { media_id: mediaId, moderation_status: 'pending_review' },
    data: { moderation_status: status, auto_check_result: autoCheck(check, status), ...(status === 'rejected' && { rejection_reason: 'content_policy' }) },
  });
  if (!count) return null; // a person decided meanwhile
  if (status !== 'pending_review') {
    await recomputeEligibility(media.user_id);
    if (status === 'rejected') {
      await notify(media.user_id, { category: 'account', title: 'Photo not approved', body: 'One of your photos could not be used. Open your profile to see why.', deepLink: 'zuneio://profile/photos' });
    }
  }
  return { status, error: check.labels?.error ?? null };
}

/** Photos still "processing" this long after their last change are retried by the sweep. */
const STUCK_AFTER_MS = 2 * 60 * 1000;

/**
 * Safety net for uploads whose job was lost (no worker was running, Redis was cleared, or the queue
 * skipped a job ID it had already seen): processes every photo left in "processing". Safe to repeat,
 * because processMedia does nothing for a photo that is no longer processing.
 */
export async function mediaSweep(now = new Date()) {
  const stuck = await prisma.tbl_profile_media.findMany({
    where: { moderation_status: 'processing', is_deleted: false, updated_date: { lt: new Date(now.getTime() - STUCK_AFTER_MS) } },
    select: { media_id: true },
    orderBy: { media_id: 'asc' },
    take: 100,
  });
  for (const { media_id } of stuck) {
    try {
      await processMedia(media_id);
    } catch (err) {
      logger.error({ err, mediaId: String(media_id) }, 'stuck photo could not be processed');
    }
  }
  if (stuck.length) logger.info({ count: stuck.length }, 'media sweep retried stuck photos');
}
