import sharp from 'sharp';
import { prisma } from '../../common/prisma.js';
import { sha256 } from '../../common/crypto.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { logger } from '../../common/logger.js';
import { storage } from '../../providers/index.js';

/**
 * "Only my matches see my photos clearly." Everyone else gets a separate picture made from a 20-pixel copy:
 * the original's address is never sent to them, and can't be worked out from the blurred one's.
 */
const SMALL = 20;
const LARGE = 400;

/** Where a photo's blurred copy lives. The original's name is random, so its hash gives nothing away. */
export const blurKeyOf = (media) => `media/${media.user_id}/blur-${sha256(media.public_key).slice(0, 40)}.jpg`;

async function makeBlur(input) {
  const tiny = await sharp(input).resize(SMALL, SMALL, { fit: 'inside' }).png().toBuffer();
  return sharp(tiny).resize(LARGE, LARGE, { fit: 'inside', kernel: 'cubic', withoutEnlargement: false }).blur(14).jpeg({ quality: 70 }).toBuffer();
}

/** media_id → the blurred copy's key, making the ones that are missing. A photo that can't be blurred is left out. */
export async function ensureBlurred(media) {
  const ids = media.map((m) => m.media_id);
  const rows = await prisma.tbl_media_blur.findMany({ where: { media_id: { in: ids } } });
  const keys = new Map(rows.map((r) => [r.media_id, r.blur_key]));
  for (const m of media) {
    if (keys.has(m.media_id) || !m.public_key) continue;
    try {
      const key = blurKeyOf(m);
      await storage.write(key, await makeBlur(await storage.read(m.public_key)));
      await prisma.tbl_media_blur.createMany({ data: [{ media_id: m.media_id, blur_key: key }], skipDuplicates: true });
      keys.set(m.media_id, key);
    } catch (err) {
      logger.warn({ err: err.message, mediaId: m.media_id.toString() }, 'a photo could not be blurred, so it is not shown');
    }
  }
  return keys;
}

/**
 * For the members among `users` (loaded with their approved media) whose photos the viewer may only see
 * blurred: user_id → (media_id → key). Anyone not in the map is shown as usual. No viewer: as a stranger sees them.
 */
export async function blurredFor(viewerId, users) {
  const ids = users.map((u) => u.user_id);
  const on = await ifMigrated(() => prisma.tbl_privacy_setting.findMany({ where: { user_id: { in: ids }, blur_photos: true }, select: { user_id: true } }), []);
  if (!on.length) return new Map();
  const blurring = new Set(on.map((r) => r.user_id));
  if (viewerId) {
    const list = [...blurring];
    const matches = await prisma.tbl_match_master.findMany({
      where: { status: 'active', OR: [{ user_low_id: viewerId, user_high_id: { in: list } }, { user_high_id: viewerId, user_low_id: { in: list } }] },
      select: { user_low_id: true, user_high_id: true },
    });
    for (const m of matches) blurring.delete(m.user_low_id === viewerId ? m.user_high_id : m.user_low_id);
  }
  const hidden = users.filter((u) => blurring.has(u.user_id));
  if (!hidden.length) return new Map();
  const keys = await ensureBlurred(hidden.flatMap((u) => u.media));
  return new Map(hidden.map((u) => [u.user_id, keys]));
}

/** Makes every copy when a member switches this on, so the first person to see them doesn't wait. */
export async function prepareBlur(userId) {
  await ensureBlurred(await prisma.tbl_profile_media.findMany({ where: { user_id: userId, is_deleted: false, moderation_status: 'approved', public_key: { not: null } } }));
}
