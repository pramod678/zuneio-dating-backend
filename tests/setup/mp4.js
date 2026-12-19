/** A tiny MP4 for tests: the right boxes, with made-up contents. `place` is written where phones write it. */
const u32 = (...n) => Buffer.concat(n.map((v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0); return b; }));
export const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body]);
};

export function makeMp4({ ms = 4000, width = 1280, height = 720, upright = true, codec = 'avc1', place = null, brand = 'isom', video = true, media = Buffer.from('pictures and sound') } = {}) {
  const matrix = upright ? u32(0, 0x10000, 0, 0xffff0000, 0, 0, 0, 0, 0x40000000) : u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);
  const tkhd = box('tkhd', u32(3, 0, 0, 1, 0, ms, 0, 0, 0, 0), matrix, u32(width << 16, height << 16));
  const handler = (h) => box('hdlr', u32(0, 0), Buffer.from(h), Buffer.alloc(13));
  const trak = (h, c) => box('trak', tkhd, box('mdia', box('mdhd', u32(0, 0, 0, 1000, ms, 0)), handler(h), box('minf', box('stbl', box('stsd', u32(0, 1), box(c, Buffer.alloc(16)))))));
  const extra = place ? [box('udta', box('©xyz', Buffer.from(place)))] : [];
  const meta = place ? [box('meta', Buffer.from(`com.apple.quicktime.location.ISO6709${place}`))] : [];
  const moov = box('moov', box('mvhd', u32(0, 0, 0, 1000, ms), Buffer.alloc(80)), ...(video ? [trak('vide', codec)] : []), trak('soun', 'mp4a'), ...extra, ...meta);
  return Buffer.concat([box('ftyp', Buffer.from(brand), u32(512)), box('mdat', media), moov]);
}
