import sharp from 'sharp';
import { prisma } from '../../common/prisma.js';
import { redis } from '../../common/redis.js';
import { logger } from '../../common/logger.js';
import { storage } from '../../providers/index.js';
import { localVision } from '../../providers/local/localVision.js';

/**
 * Photo tips, worked out on this server: sharpness, light, size and how large the face is. They describe the
 * picture, never the person: no score for looks, age, gender or skin.
 */
const CACHE_SECONDS = 30 * 86_400;
const CACHE_VERSION = 1;
const SIDE = 512;

export const LIMITS = {
  blur: 45, // variance of the Laplacian at 512 px; a sharp portrait is usually well over 100
  dark: 60, // average brightness, 0-255
  bright: 205,
  flat: 28, // standard deviation of brightness
  smallSide: 720, // pixels, shorter side
  farFace: 0.12, // face height as a share of the picture
};

/** { sharpness, brightness, contrast, shortSide, portrait } */
export async function measurePhoto(buffer) {
  const image = sharp(buffer).rotate();
  const { data, info } = await image.clone().resize(SIDE, SIDE, { fit: 'inside', withoutEnlargement: true }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h, channels: c } = info;
  const at = (x, y) => data[(y * w + x) * c];
  let sum = 0;
  let squares = 0;
  for (let i = 0; i < w * h; i++) {
    const v = data[i * c];
    sum += v;
    squares += v * v;
  }
  const mean = sum / (w * h);
  let lapSum = 0;
  let lapSquares = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const l = at(x - 1, y) + at(x + 1, y) + at(x, y - 1) + at(x, y + 1) - 4 * at(x, y);
      lapSum += l;
      lapSquares += l * l;
      n += 1;
    }
  }
  const meta = await sharp(buffer).metadata();
  const turned = (meta.orientation ?? 1) >= 5;
  const width = turned ? meta.height : meta.width;
  const height = turned ? meta.width : meta.height;
  return {
    sharpness: Math.round(lapSquares / n - (lapSum / n) ** 2),
    brightness: Math.round(mean),
    contrast: Math.round(Math.sqrt(Math.max(0, squares / (w * h) - mean * mean))),
    shortSide: Math.min(width, height),
    portrait: height >= width,
  };
}

/** Tips for one picture from its measurements and the faces found ({ count, largest }, null = not checked). */
export function photoTips(m, faces) {
  const tips = [];
  const add = (key, text) => tips.push({ key, text });
  if (m.brightness < LIMITS.dark) add('dark', 'This one is quite dark. Daylight near a window works best.');
  else if (m.brightness > LIMITS.bright) add('bright', 'This one is very bright. Try it with the light in front of you, not behind.');
  else if (m.contrast < LIMITS.flat) add('flat', 'The light is a little flat. Morning or late-afternoon light adds depth.');
  // A very dark picture also measures as blurry, so only the cause is named.
  if (m.sharpness < LIMITS.blur && m.brightness >= LIMITS.dark) add('blurry', 'This one looks soft. Wipe the lens and hold still, or use the timer.');
  if (m.shortSide < LIMITS.smallSide) add('small', 'This is a small file, so it may look rough on big screens. Upload the original if you have it.');
  if (faces) {
    if (faces.count > 1) add('group', 'There’s more than one person here. Keep group photos for later in the order so it’s clear who you are.');
    else if (faces.count === 1 && faces.largest < LIMITS.farFace) add('far', 'You’re quite far away. A closer one makes a better first photo.');
  }
  return tips;
}

/** Tips about the set as a whole. `photos`: [{ faces }] in profile order. */
export function setTips(photos, { max }) {
  const tips = [];
  const checked = photos.filter((p) => p.faces);
  const clear = (p) => p.faces?.count === 1 && p.faces.largest >= LIMITS.farFace;
  if (photos.length < 3) tips.push({ key: 'more', text: `You have ${photos.length} photo${photos.length === 1 ? '' : 's'}. Three or more give people more to ask about.` });
  if (checked.length && photos[0].faces && !clear(photos[0]) && photos.some(clear)) tips.push({ key: 'lead', text: 'Lead with a photo where you’re on your own and easy to see.' });
  if (photos.length >= 3 && photos.length < max && checked.length === photos.length && photos.every(clear)) tips.push({ key: 'variety', text: 'Every photo is a portrait. Add one of you doing something you love.' });
  return tips;
}

async function reportFor(media) {
  const key = `phototips:${CACHE_VERSION}:${media.media_id}`;
  const cached = await redis.get(key);
  if (cached) return JSON.parse(cached);
  const buffer = await storage.read(media.public_key);
  const measured = await measurePhoto(buffer);
  const faces = await localVision
    .analyseFaces(buffer)
    .catch((err) => {
      logger.warn({ err: err.message }, 'photo tips: the face check failed');
      return null;
    });
  const report = { measured, faces };
  // Without the face check the report is only good for now: try again next time.
  if (faces) await redis.set(key, JSON.stringify(report), 'EX', CACHE_SECONDS);
  return report;
}

/** The member's own approved photos with tips: { photos: [{ mediaId, good, tips }], overall }. */
export async function photoReport(userId, { max }) {
  const media = await prisma.tbl_profile_media.findMany({
    where: { user_id: userId, is_deleted: false, moderation_status: 'approved', public_key: { not: null } },
    orderBy: [{ display_order: 'asc' }, { media_id: 'asc' }],
  });
  const reports = [];
  // One at a time: the face model already runs serially and each decoded photo takes memory.
  for (const m of media) {
    try {
      reports.push({ media: m, ...(await reportFor(m)) });
    } catch (err) {
      logger.warn({ err: err.message, mediaId: String(m.media_id) }, 'photo tips: a photo could not be read');
    }
  }
  return {
    photos: reports.map((r) => {
      const tips = photoTips(r.measured, r.faces);
      return { mediaId: r.media.media_id.toString(), good: tips.length === 0, tips };
    }),
    overall: reports.length ? setTips(reports, { max }) : [],
  };
}
