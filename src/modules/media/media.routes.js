import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../common/prisma.js';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import { badRequest, notFound } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { notSuspended } from '../../middleware/auth.js';
import { storage } from '../../providers/index.js';
import { enqueue } from '../../jobs/queue.js';
import { recomputeEligibility } from '../profiles/profile.helpers.js';
import { ownMedia } from '../profiles/profile.serializer.js';
import { blurKeyOf } from '../privacy/photoBlur.js';

export const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];

export const mediaRouter = Router();
mediaRouter.use(notSuspended);

/**
 * Photos taking up a slot. An upload that never finished doesn't: it would leave a member one photo short
 * of a full set for good.
 */
const photoCount = (userId) =>
  prisma.tbl_profile_media.count({ where: { user_id: userId, is_deleted: false, moderation_status: { notIn: ['rejected', 'pending_upload'] } } });
const limitReached = (s) => badRequest('MEDIA_LIMIT_REACHED', `You can have up to ${s['discovery.max_photos']} photos`);

/** Step 1 of SRS §5.3: quota/type/size checks, then a signed URL to a private quarantine key. */
mediaRouter.post('/upload-url', async (req, res) => {
  const s = await getSettings();
  const { mimeType, sizeBytes } = parse(
    z.object({ mimeType: z.enum(ALLOWED_MIME), sizeBytes: z.number().int().positive() }),
    req.body,
  );
  if (sizeBytes > s['media.max_bytes']) throw badRequest('MEDIA_TOO_LARGE', 'This photo is too large');

  const userId = req.user.user_id;
  const current = await photoCount(userId);
  if (current >= s['discovery.max_photos']) throw limitReached(s);
  await consume(`media:${userId}`, s['media.daily_upload_limit'], 86_400, 'MEDIA_DAILY_LIMIT', 'Upload limit reached for today');

  const key = `quarantine/${userId}/${crypto.randomUUID()}`;
  const media = await prisma.tbl_profile_media.create({
    data: { user_id: userId, quarantine_key: key, mime_type: mimeType, size_bytes: sizeBytes, display_order: current },
  });
  const upload = await storage.createUploadUrl({ key, mimeType, maxBytes: sizeBytes });
  ok(res, { mediaId: media.media_id.toString(), upload }, 201);
});

/** Step 2: client confirms the upload finished; processing runs in the worker. */
mediaRouter.post('/:id/complete', async (req, res) => {
  const id = parse(idParam, req.params.id);
  const media = await prisma.tbl_profile_media.findFirst({
    where: { media_id: id, user_id: req.user.user_id, is_deleted: false },
  });
  if (!media) throw notFound();
  if (media.moderation_status !== 'pending_upload') return ok(res, ownMedia(media));

  try {
    await storage.read(media.quarantine_key);
  } catch {
    throw badRequest('MEDIA_NOT_UPLOADED', 'Upload has not finished yet');
  }
  // Several uploads can be started before any of them finishes, so the limit is checked here too.
  const s = await getSettings();
  if ((await photoCount(req.user.user_id)) >= s['discovery.max_photos']) throw limitReached(s);
  const updated = await prisma.tbl_profile_media.update({ where: { media_id: id }, data: { moderation_status: 'processing' } });
  await enqueue('media.process', { mediaId: id.toString() }, { jobId: `media-${id}` });
  const fresh = await prisma.tbl_profile_media.findUnique({ where: { media_id: id } });
  ok(res, ownMedia(fresh ?? updated));
});

mediaRouter.put('/order', async (req, res) => {
  const { mediaIds } = parse(z.object({ mediaIds: z.array(z.string().regex(/^\d+$/)).min(1).max(12) }), req.body);
  const owned = await prisma.tbl_profile_media.findMany({
    where: { user_id: req.user.user_id, is_deleted: false, media_id: { in: mediaIds.map(BigInt) } },
    select: { media_id: true },
  });
  if (owned.length !== new Set(mediaIds).size) throw notFound();
  await prisma.$transaction(
    mediaIds.map((id, i) => prisma.tbl_profile_media.update({ where: { media_id: BigInt(id) }, data: { display_order: i } })),
  );
  ok(res, { reordered: true });
});

mediaRouter.delete('/:id', async (req, res) => {
  const id = parse(idParam, req.params.id);
  const media = await prisma.tbl_profile_media.findFirst({ where: { media_id: id, user_id: req.user.user_id, is_deleted: false } });
  if (!media) throw notFound();
  await prisma.tbl_profile_media.update({
    where: { media_id: id },
    data: { is_deleted: true, deleted_by: req.user.user_id },
  });
  await Promise.all([storage.remove(media.quarantine_key), media.public_key && storage.remove(media.public_key), media.public_key && storage.remove(blurKeyOf(media))]);
  await recomputeEligibility(req.user.user_id);
  ok(res, { deleted: true });
});
