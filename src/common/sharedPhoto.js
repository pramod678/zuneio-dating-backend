import sharp from 'sharp';

/** Photos shared with several people at once: a story, a post in a club. */
const PHOTO_FORMATS = new Set(['jpeg', 'png', 'webp', 'heif']);
const MAX_PIXELS = 40_000_000;

/** Upright, at most phone-sized, and without the place and camera details phones write into photos. Null if it can't be read. */
export async function cleanPhoto(input) {
  try {
    const { format } = await sharp(input, { limitInputPixels: MAX_PIXELS }).metadata();
    if (!PHOTO_FORMATS.has(format)) return null;
    return await sharp(input, { limitInputPixels: MAX_PIXELS }).rotate().resize(1440, 2560, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85, mozjpeg: true }).toBuffer({ resolveWithObject: true });
  } catch {
    return null;
  }
}

/** A drawing or a screenshot is fine to share here; only what the check finds unsuitable, or can't judge, isn't. */
export const passes = (check) => check.decision === 'approve' || check.reason === 'not_a_real_photo';
