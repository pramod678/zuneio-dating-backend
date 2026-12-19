import crypto from 'node:crypto';
import { prisma } from '../../common/prisma.js';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { logger } from '../../common/logger.js';
import { readMp4, withoutMetadata } from '../../common/mp4.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { env } from '../../config/env.js';
import { moderationProvider, storage } from '../../providers/index.js';
import { canReadVideo, videoFrames } from '../../providers/local/videoFrames.js';
import { requireFeature } from '../billing/billing.service.js';
import { isBlockedEitherWay } from '../discovery/discovery.service.js';
import { VIDEO_BODY } from './chat.cards.js';
import { assertMediaAllowed } from './chat.media.js';
import { participantView, sendMessage } from './chat.service.js';

/**
 * Video messages: short videos recorded in the app, for a match who has answered (like photos).
 *
 * The app asks for an upload link, uploads, then sends. When it is sent the file is checked: a playable MP4 no
 * longer than allowed, with place and device details blanked. With FFMPEG_PATH set, a few pictures from it go
 * through the same local check as chat photos. Nobody is shown a video the check didn't clear until they choose to.
 */
export const VIDEO_MIME = ['video/mp4'];
const ONE = 'Video messages are included with our paid plans. Upgrade to send one.';
const DAY = 86_400_000;

async function requireVideos(userId) {
  const s = await getSettings();
  if (s['messages.video_enabled'] !== 1) throw forbidden('VIDEO_OFF', 'Video messages aren’t available at the moment');
  await requireFeature(userId, 'videoMessages', ONE);
  return s;
}

/** The most this server can take: what staff allow, and what it can read back to check. */
export const videoMaxBytes = (s) => Math.min(s['messages.video_max_bytes'], env.STORAGE_MAX_READ_BYTES);

const tooLong = (s) => badRequest('MSG_VIDEO_TOO_LONG', `Video messages can be up to ${s['messages.video_max_seconds']} seconds`);
// Phones stop a moment after they are told to.
const longerThan = (s, ms) => ms > s['messages.video_max_seconds'] * 1000 + 1000;

/** Step 1: checks, then a signed upload link. */
export async function startVideo(user, conversationId, { mimeType, sizeBytes, durationMs, mirrored = false }) {
  const s = await requireVideos(user.user_id);
  const { other } = await participantView(user.user_id, conversationId);
  if (await isBlockedEitherWay(user.user_id, other.user_id)) throw notFound();
  await assertMediaAllowed(conversationId, other, s, 'video messages');
  if (!VIDEO_MIME.includes(mimeType)) throw badRequest('MEDIA_TYPE_NOT_ALLOWED', 'Video messages must be MP4 videos');
  if (sizeBytes > videoMaxBytes(s)) throw badRequest('MEDIA_TOO_LARGE', 'This video is too large. Try a shorter one.');
  if (longerThan(s, durationMs)) throw tooLong(s);
  await consume(`chat:attachments:${user.user_id}`, s['messages.attachments_per_day'], 86_400, 'MEDIA_DAILY_LIMIT', 'You have sent a lot of photos, voice messages and videos today. Try again tomorrow.');

  const key = `quarantine/chat/${conversationId}/${crypto.randomUUID()}`;
  const video = await prisma.tbl_chat_video.create({ data: { conversation_id: conversationId, uploader_user_id: user.user_id, quarantine_key: key, size_bytes: sizeBytes, duration_ms: durationMs, mirrored } });
  return { videoId: video.video_id.toString(), upload: await storage.createUploadUrl({ key, mimeType, maxBytes: sizeBytes }) };
}

async function refuse(video, reason, error) {
  await prisma.tbl_chat_video.update({ where: { video_id: video.video_id }, data: { status: 'rejected', safety_check: reason } });
  await storage.remove(video.quarantine_key).catch(() => {});
  throw error;
}

/** clear, flagged, rejected, or unchecked when this server has no way to look inside a video (or it failed). */
export async function checkVideo(buffer, durationMs) {
  if (!canReadVideo()) return 'unchecked';
  try {
    let result = 'clear';
    for (const frame of await videoFrames(buffer, durationMs)) {
      const { decision } = await moderationProvider.checkImage(frame, { requireFace: false });
      if (decision === 'reject') return 'rejected';
      if (decision !== 'approve') result = 'flagged';
    }
    return result;
  } catch (err) {
    logger.error({ err }, 'a video message could not be checked; it is sent covered');
    return 'unchecked';
  }
}

async function readyVideo(video, s) {
  if (video.status === 'rejected') throw badRequest('MSG_MEDIA_REJECTED', 'This can’t be sent.');
  if (video.status === 'ready') return video;
  let input;
  try {
    input = await storage.read(video.quarantine_key);
  } catch (err) {
    if (err.code === 'MEDIA_TOO_LARGE') await refuse(video, 'too_large', badRequest('MEDIA_TOO_LARGE', 'This video is too large. Try a shorter one.'));
    throw badRequest('MEDIA_NOT_UPLOADED', 'Upload has not finished yet');
  }
  if (input.length > videoMaxBytes(s)) await refuse(video, 'too_large', badRequest('MEDIA_TOO_LARGE', 'This video is too large. Try a shorter one.'));
  const info = readMp4(input);
  if (!info) await refuse(video, 'invalid_file', badRequest('MSG_MEDIA_REJECTED', 'This video can’t be played. Record it again.'));
  if (longerThan(s, info.durationMs)) await refuse(video, 'too_long', tooLong(s));
  const data = withoutMetadata(input);
  const check = await checkVideo(data, info.durationMs);
  if (check === 'rejected') await refuse(video, 'rejected', badRequest('MSG_MEDIA_REJECTED', 'This video goes against our community guidelines and wasn’t sent.'));
  const key = `chat/${video.conversation_id}/${crypto.randomUUID()}.mp4`;
  await storage.write(key, data);
  // Two sends at once: the first one's copy counts.
  const { count } = await prisma.tbl_chat_video.updateMany({
    where: { video_id: video.video_id, status: 'pending_upload' },
    data: { status: 'ready', storage_key: key, size_bytes: data.length, width: info.width, height: info.height, duration_ms: info.durationMs, safety_check: check },
  });
  if (!count) await storage.remove(key).catch(() => {});
  await storage.remove(video.quarantine_key).catch(() => {});
  return prisma.tbl_chat_video.findUnique({ where: { video_id: video.video_id } });
}

/** Step 2: the uploaded video goes out as a message. A retry with the same clientMessageId returns the first one. */
export async function sendVideo(user, conversationId, videoId, { clientMessageId, replyToId }) {
  const s = await requireVideos(user.user_id);
  return sendMessage(user, conversationId, { body: VIDEO_BODY, clientMessageId, replyToId }, {
    fixedText: true,
    prepare: async ({ other }) => {
      await assertMediaAllowed(conversationId, other, s, 'video messages');
      const row = await prisma.tbl_chat_video.findFirst({ where: { video_id: videoId, uploader_user_id: user.user_id, conversation_id: conversationId } });
      if (!row) throw notFound('MEDIA_NOT_FOUND', 'This video is no longer available. Record it again.');
      if (row.message_id) throw conflict('MEDIA_ALREADY_SENT', 'This was already sent');
      const v = await readyVideo(row, s);
      return {
        gif: { video: { key: v.storage_key, width: v.width, height: v.height, durationMs: v.duration_ms, mirrored: v.mirrored, check: v.safety_check } },
        onCreated: async (tx, messageId) => {
          const { count } = await tx.tbl_chat_video.updateMany({ where: { video_id: videoId, message_id: null }, data: { message_id: messageId } });
          if (!count) throw conflict('MEDIA_ALREADY_SENT', 'This was already sent');
        },
      };
    },
  });
}

/** Scheduled: files that were uploaded, or asked for, but never sent within a day. */
export async function videosSweep(now = new Date()) {
  const rows = await prisma.tbl_chat_video.findMany({ where: { message_id: null, created_date: { lt: new Date(now.getTime() - DAY) } }, orderBy: { video_id: 'asc' }, take: 200 });
  let removed = 0;
  for (const v of rows) {
    try {
      for (const key of [v.quarantine_key, v.storage_key].filter(Boolean)) await storage.remove(key);
      await prisma.tbl_chat_video.deleteMany({ where: { video_id: v.video_id, message_id: null } });
      removed += 1;
    } catch (err) {
      logger.error({ err, videoId: v.video_id.toString() }, 'an unsent video could not be removed');
    }
  }
  return removed;
}
