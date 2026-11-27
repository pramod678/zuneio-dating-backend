import crypto from 'node:crypto';
import sharp from 'sharp';
import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { moderationProvider, storage } from '../../providers/index.js';
import { recomputeEligibility } from '../profiles/profile.helpers.js';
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

  const reject = async (reason) => {
    await prisma.tbl_profile_media.update({
      where: { media_id: mediaId },
      data: { moderation_status: 'rejected', rejection_reason: reason, auto_check_result: reason },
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

  const check = await moderationProvider.checkImage(output);
  if (check.decision === 'reject') return reject('content_policy');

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
      moderation_status: check.decision === 'approve' ? 'approved' : 'pending_review',
      auto_check_result: check.decision,
    },
  });
  logger.info({ mediaId: String(mediaId), decision: check.decision }, 'media processed');
  await recomputeEligibility(media.user_id);
}
