export async function transparentPng(value) {
  try { return await readPng(value); } catch { return false; }
}

async function readPng(value) {
  if (typeof value !== 'string' || value.length > 260000 || !value.startsWith('data:image/png;base64,')) return false;
  const bytes = Uint8Array.from(atob(value.slice(22)), char => char.charCodeAt(0));
  const header = new DataView(bytes.buffer);
  if (bytes.length < 45 || header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a ||
      header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452) return false;
  const w = header.getUint32(16), h = header.getUint32(20);
  if (!w || !h || w > 256 || h > 256 || bytes[24] !== 8 || bytes[25] !== 6 ||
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
      const p = a + b - c;
      const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      pixels[i] += [0, a, b, (a + b) >> 1, paeth][filter];
      opaque ||= pixels[i] >= 128;
      clear ||= pixels[i] === 0;
    }
  }
  return opaque && clear;
}

export function validAvatarSettings(value) {
  return value && Array.isArray(value.expressions) && value.expressions.length >= 1 && value.expressions.length <= 5 &&
    Number.isFinite(value.depth) && value.depth >= .1 && value.depth <= 1.5 &&
    Array.isArray(value.parts) && value.parts.length === 3 &&
    value.parts.every(part => part && Number.isFinite(part.depth) && part.depth >= .25 && part.depth <= 2.5 &&
      Number.isFinite(part.angle) && Math.abs(part.angle) <= 90) &&
    value.expressions.every(face => face && typeof face.name === 'string' && face.name.trim() && face.name.length <= 20 &&
      typeof face.front === 'string' && typeof face.back === 'string');
}
