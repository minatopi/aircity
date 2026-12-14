import { transparentPng } from './validate-avatar.mjs';

export function imageUrl(value) {
  try {
    const url = new URL(value);
    return url.origin === 'https://i.ibb.co' && !url.username && !url.password &&
      /^\/[a-zA-Z0-9/_.-]+$/.test(url.pathname) && !url.search && !url.hash ? url.href : null;
  } catch {
    return null;
  }
}

export async function storeImages(avatar, previous, version, key) {
  const existing = new Map();
  for (const [index, expression] of (previous?.expressions ?? []).entries()) {
    for (const side of ['front', 'back']) {
      existing.set('/api/appearance/' + version + '/' + index + '/' + side, expression[side]);
    }
  }
  const faces = new Set(avatar.expressions.flatMap(face => [face.front, face.back]));
  for (const face of faces) {
    if (!existing.has(face) && !await transparentPng(face)) return null;
  }
  for (const face of faces) {
    if (existing.has(face)) continue;
    if (!key) throw new Error('IMGBB_NOT_CONFIGURED');
    const form = new FormData();
    form.set('image', face.slice(22));
    const requestUrl = new URL('https://api.imgbb.com/1/upload');
    requestUrl.searchParams.set('key', key);
    let url;
    try {
      const response = await fetch(requestUrl, { method: 'POST', body: form, redirect: 'error' });
      const payload = await response.json();
      url = response.ok && payload.success && imageUrl(payload.data?.image?.url ?? payload.data?.url);
    } catch {
      throw new Error('IMGBB_UPLOAD_FAILED');
    }
    if (!url) throw new Error('IMGBB_UPLOAD_FAILED');
    existing.set(face, url);
  }
  return {
    depth: avatar.depth,
    mirrored: avatar.mirrored === true,
    regions: avatar.regions.map(({ depth, angle, points }) => ({ depth, angle, points })),
    expressions: avatar.expressions.map(face => ({
      name: face.name, front: existing.get(face.front), back: existing.get(face.back)
    }))
  };
}

export function clientAvatar(avatar, version) {
  const { parts, ...current } = avatar;
  const regions = avatar.regions ?? (parts ?? []).flatMap((part, i) => {
    if (part.depth === 1 && part.angle === 0) return [];
    const top = i / 3, bottom = (i + 1) / 3;
    return [{ ...part, points: [[0, top], [1, top], [1, bottom], [0, bottom]] }];
  });
  return {
    ...current,
    regions,
    expressions: avatar.expressions.map((face, index) => {
      const prefix = '/api/appearance/' + version + '/' + index;
      return { name: face.name, front: prefix + '/front', back: prefix + '/back' };
    })
  };
}
