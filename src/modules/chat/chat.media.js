import crypto from 'node:crypto';
import sharp from 'sharp';
import { prisma } from '../../common/prisma.js';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { gifProvider, moderationProvider, storage } from '../../providers/index.js';
import { requireFeature } from '../billing/billing.service.js';

/**
 * Photos, voice notes and GIFs in chat (FR-MSG-13/14).
 *
 * Upload: POST /conversations/:id/attachments returns a signed URL to a private quarantine key; the
 * app uploads there, then sends a message with the attachmentId. The attachment is checked when the
 * message is sent ("pre-send scanning"): a photo is decoded and re-encoded (dropping EXIF/GPS) and
 * scanned, a voice note must be AAC audio. Files are served only by short-lived signed URLs.
 */

export const PHOTO_MIME = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
export const VOICE_MIME = ['audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac'];
const PHOTO_FORMATS = new Set(['jpeg', 'png', 'webp', 'heif']);
const MAX_PIXELS = 40_000_000;
const LINK_SECONDS = 3600;

/**
 * Photos and voice notes unlock once the other member has replied at least once, so nobody gets
 * media from someone they never answered. GIFs and text are always allowed.
 */
export async function assertMediaAllowed(conversationId, other, s, what = 'photos and voice messages') {
  if (!s['messages.media_after_reply']) return;
  const replied = await prisma.tbl_message.count({ where: { conversation_id: conversationId, sender_user_id: other.user_id, is_deleted: false, call_id: null } });
  if (!replied) {
    const name = other.profile?.display_name ?? 'they';
    throw forbidden('MSG_MEDIA_AFTER_REPLY', `You can send ${what} once ${name} has replied.`);
  }
}

/** Step 1: checks, then a signed upload URL. */
export async function createAttachment(user, { conversationId, other }, { kind, mimeType, sizeBytes, durationMs, waveform }) {
  const s = await getSettings();
  await requireFeature(
    user.user_id,
    kind === 'photo' ? 'chatPhotos' : 'voiceMessages',
    kind === 'photo' ? 'Sending photos is included with our paid plans. Upgrade to send one.' : 'Voice messages are included with our paid plans. Upgrade to send one.',
  );
  await assertMediaAllowed(conversationId, other, s);
  if (kind === 'photo') {
    if (!PHOTO_MIME.includes(mimeType)) throw badRequest('MEDIA_TYPE_NOT_ALLOWED', 'Send a JPEG, PNG, WebP or HEIC photo');
    if (sizeBytes > s['media.max_bytes']) throw badRequest('MEDIA_TOO_LARGE', 'This photo is too large');
  } else {
    if (!VOICE_MIME.includes(mimeType)) throw badRequest('MEDIA_TYPE_NOT_ALLOWED', 'Voice messages must be AAC audio');
    if (sizeBytes > s['messages.voice_max_bytes']) throw badRequest('MEDIA_TOO_LARGE', 'This voice message is too long');
    if (!durationMs || durationMs > s['messages.voice_max_seconds'] * 1000 + 500) {
      throw badRequest('MSG_VOICE_TOO_LONG', `Voice messages can be up to ${Math.round(s['messages.voice_max_seconds'] / 60)} minutes`);
    }
  }
  await consume(`chat:attachments:${user.user_id}`, s['messages.attachments_per_day'], 86_400, 'MEDIA_DAILY_LIMIT', 'You have sent a lot of photos and voice messages today. Try again tomorrow.');

  const key = `quarantine/chat/${conversationId}/${crypto.randomUUID()}`;
  const attachment = await prisma.tbl_message_attachment.create({
    data: {
      conversation_id: conversationId,
      uploader_user_id: user.user_id,
      kind,
      quarantine_key: key,
      mime_type: mimeType,
      size_bytes: sizeBytes,
      duration_ms: kind === 'voice' ? durationMs : null,
      waveform: kind === 'voice' ? (waveform ?? []).slice(0, 64).map((v) => Math.max(0, Math.min(100, Math.round(v)))) : [],
    },
  });
  const upload = await storage.createUploadUrl({ key, mimeType, maxBytes: sizeBytes });
  return { attachmentId: attachment.attachment_id.toString(), upload };
}

/** MP4/M4A ("ftyp" box) or raw ADTS AAC. */
const looksLikeAac = (b) => b.length > 12 && (b.toString('latin1', 4, 8) === 'ftyp' || (b[0] === 0xff && (b[1] & 0xf6) === 0xf0));

async function reject(att, reason, message) {
  await prisma.tbl_message_attachment.update({ where: { attachment_id: att.attachment_id }, data: { status: 'rejected', safety_check: reason } });
  await storage.remove(att.quarantine_key).catch(() => {});
  throw badRequest('MSG_MEDIA_REJECTED', message);
}

/**
 * Step 2, when the message is sent: the attachment must be the sender's, for this conversation and
 * unused. Checks and stores it on first use; a retried send reuses the result.
 */
export async function readyAttachment(meId, conversationId, attachmentId) {
  const att = await prisma.tbl_message_attachment.findFirst({ where: { attachment_id: attachmentId, uploader_user_id: meId, conversation_id: conversationId } });
  if (!att) throw notFound('MEDIA_NOT_FOUND', 'This photo or voice message is no longer available. Try again.');
  if (att.message_id) throw conflict('MEDIA_ALREADY_SENT', 'This was already sent');
  if (att.status === 'rejected') throw badRequest('MSG_MEDIA_REJECTED', 'This can’t be sent.');
  if (att.status === 'ready') return att;

  let input;
  try {
    input = await storage.read(att.quarantine_key);
  } catch {
    throw badRequest('MEDIA_NOT_UPLOADED', 'Upload has not finished yet');
  }

  let update;
  if (att.kind === 'photo') {
    let meta;
    try {
      meta = await sharp(input, { limitInputPixels: MAX_PIXELS }).metadata();
    } catch {
      return reject(att, 'invalid_file', 'This photo can’t be opened. Try another one.');
    }
    if (!PHOTO_FORMATS.has(meta.format)) return reject(att, 'unsupported_format', 'Send a JPEG, PNG, WebP or HEIC photo');
    // Re-encoding drops EXIF/GPS metadata (sharp writes none unless asked).
    const { data, info } = await sharp(input, { limitInputPixels: MAX_PIXELS })
      .rotate()
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    const check = await moderationProvider.checkImage(data, { requireFace: false });
    if (check.decision === 'reject') return reject(att, 'rejected', 'This photo goes against our community guidelines and wasn’t sent.');
    const key = `chat/${conversationId}/${crypto.randomUUID()}.jpg`;
    await storage.write(key, data);
    // Anything the scanner didn't clear arrives blurred; the receiver chooses to view or report (FR-SAFE-14).
    update = { storage_key: key, mime_type: 'image/jpeg', size_bytes: data.length, width: info.width, height: info.height, safety_check: check.decision === 'approve' ? 'clear' : 'flagged' };
  } else {
    if (!looksLikeAac(input)) return reject(att, 'invalid_file', 'This voice message can’t be played. Record it again.');
    const key = `chat/${conversationId}/${crypto.randomUUID()}.m4a`;
    await storage.write(key, input);
    update = { storage_key: key, mime_type: 'audio/mp4', size_bytes: input.length, safety_check: 'clear' };
  }
  await storage.remove(att.quarantine_key).catch(() => {});
  return prisma.tbl_message_attachment.update({ where: { attachment_id: att.attachment_id }, data: { status: 'ready', ...update } });
}

/** The attachment as one member sees it: a short-lived link, and a blur flag for the receiver. */
export function attachmentView(att, mine) {
  if (!att?.storage_key || att.status !== 'ready') return null;
  return {
    kind: att.kind,
    url: storage.createDownloadUrl(att.storage_key, LINK_SECONDS, { contentType: att.mime_type }),
    mimeType: att.mime_type,
    width: att.width,
    height: att.height,
    durationMs: att.duration_ms,
    waveform: att.waveform,
    blurred: !mine && att.safety_check === 'flagged',
  };
}

// ───────────────────────────────────────── GIFs

const GIF_UPGRADE = 'GIFs are included with our paid plans. Upgrade to send them.';

export async function gifsAvailable() {
  const s = await getSettings();
  return Boolean(s['messages.gifs_enabled']) && gifProvider.enabled();
}

export async function findGifs(userId, { q, offset }) {
  if (!(await gifsAvailable())) throw forbidden('GIFS_UNAVAILABLE', 'GIFs are not available right now');
  await requireFeature(userId, 'gifs', GIF_UPGRADE);
  await consume(`gifs:${userId}`, 60, 60, 'RATE_LIMITED', 'Slow down a little');
  try {
    return q ? await gifProvider.search(q, offset) : await gifProvider.trending(offset);
  } catch {
    throw conflict('GIFS_UNAVAILABLE', 'GIFs can’t load right now. Try again in a moment.');
  }
}

/** Looks the GIF up again, so only real, suitably rated GIFs can be sent. */
export async function resolveGif(userId, id) {
  if (!(await gifsAvailable())) throw forbidden('GIFS_UNAVAILABLE', 'GIFs are not available right now');
  await requireFeature(userId, 'gifs', GIF_UPGRADE);
  let gif;
  try {
    gif = await gifProvider.get(id);
  } catch {
    throw conflict('GIFS_UNAVAILABLE', 'GIFs can’t load right now. Try again in a moment.');
  }
  if (!gif) throw badRequest('MSG_GIF_UNAVAILABLE', 'This GIF isn’t available');
  return gif;
}
