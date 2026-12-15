// Shared by the dashboard and the API. Accept a bounded, non-fragmented MP4
// with exactly one video track. Muting playback alone cannot remove an audio track.
export const motionLimit = 2_000_000;

export function isSilentMp4(bytes) {
  if (bytes.length > motionLimit) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const tag = offset => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  let remaining = 4096;

  function boxes({ start, end }, skip = 0) {
    const result = [];
    for (let pos = start + skip; pos < end;) {
      if (--remaining < 0 || end - pos < 8) throw new Error('invalid box');
      const size = view.getUint32(pos);
      if (size < 8 || size > end - pos) throw new Error('invalid size');
      result.push({ type: tag(pos + 4), start: pos + 8, end: pos + size });
      pos += size;
    }
    return result;
  }

  function one(list, type, minimum = 1) {
    const matches = list.filter(box => box.type === type);
    const box = matches[0];
    if (matches.length !== 1 || box.end - box.start < minimum) throw new Error('invalid ' + type);
    return box;
  }

  try {
    const root = boxes({ start: 0, end: bytes.length });
    const brand = one(root, 'ftyp', 8);
    if (root[0] !== brand || !/^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(tag(brand.start))) return false;
    if (root.some(box => box.type === 'moof')) return false;
    const data = one(root, 'mdat');
    const movie = boxes(one(root, 'moov'));
    one(movie, 'mvhd', 100);
    const track = boxes(one(movie, 'trak'));
    one(track, 'tkhd', 84);
    const media = boxes(one(track, 'mdia'));
    if (tag(one(media, 'hdlr', 12).start + 8) !== 'vide') return false;
    const info = boxes(one(media, 'minf'));
    const table = boxes(one(info, 'stbl'));
    const descriptions = one(table, 'stsd', 8);
    const entries = boxes(descriptions, 8);
    if (view.getUint32(descriptions.start + 4) !== 1 || entries.length !== 1) return false;
    const codec = entries[0].type;
    if (!['avc1', 'vp09'].includes(codec)) return false;
    one(boxes(entries[0], 78), codec === 'avc1' ? 'avcC' : 'vpcC', 8);
    const sizes = one(table, 'stsz', 12);
    const count = view.getUint32(sizes.start + 8);
    if (!count || count > data.end - data.start) return false;
    let total = count * view.getUint32(sizes.start + 4);
    if (!total) {
      if (sizes.end - sizes.start !== 12 + count * 4) return false;
      for (let pos = sizes.start + 12; pos < sizes.end; pos += 4) total += view.getUint32(pos);
    }
    return total > 0 && total <= data.end - data.start;
  } catch {
    return false;
  }
}
