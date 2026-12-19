/**
 * Reads what a short MP4 says about itself and blanks its descriptive metadata, without decoding anything.
 *
 * An MP4 is a tree of boxes: a 4-byte size, a 4-letter type, then the contents. `moov` describes the tracks and
 * `mdat` holds the pictures and sound. Phones write where a video was recorded into `udta` and `meta` boxes; these
 * become `free` (ignored by every player) with zeroes inside, keeping their size, so the offsets into `mdat` stay right.
 */
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts']);
const DESCRIPTIVE = new Set(['udta', 'meta', 'uuid']);
/** H.264 and H.265, which iPhones and Android phones record and play. */
const VIDEO_CODECS = new Set(['avc1', 'avc3', 'hvc1', 'hev1']);
const MAX_BOXES = 5000;

/** Calls `visit(type, contentStart, end, start, path)` for every box; throws on sizes that don't add up. */
function walk(buf, visit, start = 0, end = buf.length, path = '', budget = { left: MAX_BOXES }) {
  let at = start;
  while (at + 8 <= end) {
    if (--budget.left < 0) throw new Error('too many boxes');
    let size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    let head = 8;
    if (size === 1) {
      if (at + 16 > end) throw new Error('cut short');
      size = Number(buf.readBigUInt64BE(at + 8));
      head = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < head || at + size > end) throw new Error('bad box size');
    visit(type, at + head, at + size, at, path);
    if (CONTAINERS.has(type)) walk(buf, visit, at + head, at + size, `${path}/${type}`, budget);
    at += size;
  }
}

/** Length in milliseconds from an mvhd or mdhd box. */
function lengthMs(buf, at, end) {
  const long = buf[at] === 1;
  if (at + (long ? 32 : 20) > end) throw new Error('cut short');
  const scale = buf.readUInt32BE(at + (long ? 20 : 12));
  const units = long ? Number(buf.readBigUInt64BE(at + 24)) : buf.readUInt32BE(at + 16);
  // All ones means "unknown".
  if (!scale || (!long && units === 0xffffffff)) return 0;
  return Math.round((units / scale) * 1000);
}

/** Displayed size from a tkhd box: 16.16 numbers at its end, turned when the matrix says the phone was upright. */
function shownSize(buf, at, end) {
  const matrix = at + (buf[at] === 1 ? 52 : 40);
  if (matrix + 44 > end) throw new Error('cut short');
  const [width, height] = [buf.readUInt32BE(matrix + 36) >>> 16, buf.readUInt32BE(matrix + 40) >>> 16];
  const turned = buf.readInt32BE(matrix) === 0 && buf.readInt32BE(matrix + 16) === 0;
  return turned ? { width: height, height: width } : { width, height };
}

/** { durationMs, width, height, codec }, or null when this isn't a playable H.264/H.265 MP4. */
export function readMp4(buf) {
  if (buf.length < 16 || buf.toString('latin1', 4, 8) !== 'ftyp') return null;
  const tracks = [];
  let durationMs = 0;
  let hasMedia = false;
  try {
    walk(buf, (type, at, end, _start, path) => {
      if (type === 'mdat' && !path && end > at) hasMedia = true;
      if (type === 'trak' && path === '/moov') tracks.push({});
      const track = tracks.at(-1);
      if (type === 'mvhd' && path === '/moov') durationMs = Math.max(durationMs, lengthMs(buf, at, end));
      if (!track) return;
      if (type === 'tkhd') Object.assign(track, shownSize(buf, at, end));
      if (type === 'mdhd') durationMs = Math.max(durationMs, lengthMs(buf, at, end));
      if (type === 'hdlr' && path.endsWith('/mdia')) track.handler = buf.toString('latin1', at + 8, at + 12);
      // stsd: version and flags, how many entries, then the first entry, itself a box named after the codec.
      if (type === 'stsd' && at + 16 <= end) track.codec = buf.toString('latin1', at + 12, at + 16);
    });
  } catch {
    return null;
  }
  const video = tracks.find((t) => t.handler === 'vide');
  if (!hasMedia || !video || !VIDEO_CODECS.has(video.codec) || !durationMs || !video.width || !video.height) return null;
  return { durationMs, width: video.width, height: video.height, codec: video.codec };
}

/** A copy without descriptive metadata (place, device, titles). Call it only on a file `readMp4` accepted. */
export function withoutMetadata(buf) {
  const out = Buffer.from(buf);
  walk(buf, (type, at, end, start) => {
    if (!DESCRIPTIVE.has(type)) return;
    out.write('free', start + 4, 'latin1');
    out.fill(0, at, end);
  });
  return out;
}
