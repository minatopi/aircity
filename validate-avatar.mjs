export async function transparentPng(value) {
  try { return await readPng(value); } catch { return false; }
}

async function readPng(value) {
  if (typeof value !== 'string' || value.length > 800000 || !value.startsWith('data:image/png;base64,')) return false;
  const bytes = Uint8Array.from(atob(value.slice(22)), char => char.charCodeAt(0));
  const header = new DataView(bytes.buffer);
  if (bytes.length < 45 || header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a ||
      header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452) return false;
  const w = header.getUint32(16), h = header.getUint32(20);
  if (!w || !h || w > 384 || h > 384 || bytes[24] !== 8 || bytes[25] !== 6 ||
      bytes[26] || bytes[27] || bytes[28]) return false;
  const chunks = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = header.getUint32(offset), type = header.getUint32(offset + 4);
    if (offset + 12 + size > bytes.length) return false;
    if (type === 0x49444154) chunks.push(bytes.slice(offset + 8, offset + 8 + size));
    if (type === 0x49454e44) break;
    offset += size + 12;
  }
  const reader = new Blob(chunks).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  const stride = 4 * w + 1, pixels = new Uint8Array(stride * h);
  let length = 0;
  while (true) {
    const { value: piece, done } = await reader.read();
    if (done) break;
    if (length + piece.length > pixels.length) {
      await reader.cancel();
      return false;
    }
    pixels.set(piece, length);
    length += piece.length;
  }
  if (length !== pixels.length) return false;
  let opaque = false, clear = false;
  for (let y = 0; y < h; y++) {
    const row = y * stride, filter = pixels[row];
    if (filter > 4) return false;
    for (let x = 0; x < w; x++) {
      const i = row + 4 * x + 4;
      const a = x ? pixels[i - 4] : 0, b = y ? pixels[i - stride] : 0;
      const c = x && y ? pixels[i - stride - 4] : 0;
      if (filter === 1) pixels[i] += a;
      else if (filter === 2) pixels[i] += b;
      else if (filter === 3) pixels[i] += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        pixels[i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      opaque ||= pixels[i] >= 128;
      clear ||= pixels[i] === 0;
    }
  }
  return opaque && clear;
}

export function validSeatRig(rig) {
  return !!rig && Number.isFinite(rig.waist) && Number.isFinite(rig.knees) &&
    rig.waist >= .26 && rig.waist <= .74 && rig.knees <= .92 && rig.knees - rig.waist >= .08;
}

export function validAvatarSettings(value) {
  return value && Array.isArray(value.expressions) && value.expressions.length >= 1 && value.expressions.length <= 5 &&
    validSeatRig(value.seatRig) &&
    (value.mirrored === undefined || typeof value.mirrored === 'boolean') && Number.isFinite(value.depth) && value.depth >= .1 && value.depth <= 1.5 &&
    Array.isArray(value.regions) && value.regions.length <= 8 &&
    value.regions.every(region => region && Number.isFinite(region.depth) && region.depth >= .25 && region.depth <= 2.5 &&
      Number.isFinite(region.angle) && Math.abs(region.angle) <= 90 &&
      Array.isArray(region.points) && region.points.length >= 3 && region.points.length <= 40 &&
      region.points.every(point => Array.isArray(point) && point.length === 2 &&
        point.every(n => Number.isFinite(n) && n >= 0 && n <= 1))) &&
    value.expressions.every(face => face && typeof face.name === 'string' && face.name.trim() && face.name.length <= 20 &&
      typeof face.front === 'string' && typeof face.back === 'string');
}
