import { transparentPng } from './validate-avatar.mjs';

export function imageUrl(value) {
  try {
    const url = new URL(value);
    return url.origin === 'https://i.ibb.co' && !url.username && !url.password &&
      url.pathname.length > 1 && !url.hash ? url.href : null;
  } catch {
    return null;
  }
}

export async function uploadDriveImage(key,base64){
  const {response,body}=await postImage(key,base64);
  const url=imageUrl(body?.data?.image?.url)||imageUrl(body?.data?.url);
  if(!response.ok||!url||body?.success===false)throw Error('IMGBB_UPLOAD_FAILED');
  return url;
}

async function postImage(key, image) {
  let url = new URL('https://api.imgbb.com/1/upload');
  url.searchParams.set('key', key);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 25000);
  try {
    for (let redirects = 0; redirects <= 2; redirects++) {
      const form = new FormData();
      if (typeof image === 'string') form.set('image', image);
      else form.set('image', image, 'avatar.png');
      const response = await fetch(url.href, {
        method: 'POST', body: form, redirect: 'manual', signal: deadline.signal
      });
      if (![301,302,303,307,308].includes(response.status)) {
        const body = await response.json().catch(() => null);
        return { response, body };
      }
      const location = response.headers.get('Location');
      const next = location ? new URL(location, url) : null;
      if (!next || next.origin !== 'https://api.imgbb.com' || next.username || next.password) break;
      next.searchParams.set('key', key);
      url = next;
    }
    throw new Error('IMGBB_REDIRECT');
  } catch (error) {
    if (error.message === 'IMGBB_REDIRECT') throw error;
    throw new Error(deadline.signal.aborted ? 'IMGBB_TIMEOUT' : 'IMGBB_UNREACHABLE');
  } finally {
    clearTimeout(timer);
  }
}

export async function storeImages(avatar, previous, version, key) {
  const sizes = new Map();
  const existing = new Map();
  for (const [index, expression] of (previous?.expressions ?? []).entries()) {
    for (const side of ['front', 'back']) {
      sizes.set(expression[side],previous.imageBytes?.[expression[side]]??0);
      existing.set('/api/appearance/' + version + '/' + index + '/' + side, expression[side]);
    }
  }
  const faces = new Set(avatar.expressions.flatMap(face => [face.front, face.back]));
  for (const face of faces) {
    if (!existing.has(face) && !await transparentPng(face)) return null;
  }
  for (const face of faces) {
    if (existing.has(face)) continue;
    if (!key?.trim()) throw new Error('IMGBB_NOT_CONFIGURED');
    const payload = face.slice(22);
    const binary = Uint8Array.from(atob(payload), value => value.charCodeAt(0));
    let url, failure;
    for (const image of [new Blob([binary], { type: 'image/png' }), payload]) {
      try {
        const { response, body } = await postImage(key.trim(), image);
        if (response.ok && body?.success !== false) {
          url = imageUrl(body?.data?.image?.url) || imageUrl(body?.data?.url) || imageUrl(body?.data?.display_url);
        }
        if (url) break;
        failure = new Error('IMGBB_HTTP_' + response.status);
        if (![400,415,422,500,502,503,504].includes(response.status)) break;
      } catch (error) {
        failure = error;
        if (error.message === 'IMGBB_REDIRECT') break;
      }
    }
    if (!url) throw failure;
    sizes.set(url,binary.length);
    existing.set(face, url);
  }
  return {
    imageBytes:Object.fromEntries([...faces].map(face=>[existing.get(face),sizes.get(existing.get(face))])),
    depth: avatar.depth,
    seatRig: { waist: avatar.seatRig.waist, knees: avatar.seatRig.knees },
    mirrored: avatar.mirrored === true,
    regions: avatar.regions.map(({ depth, angle, points }) => ({ depth, angle, points })),
    expressions: avatar.expressions.map(face => ({
      name: face.name, front: existing.get(face.front), back: existing.get(face.back)
    }))
  };
}

export function clientAvatar(avatar, version) {
  const { parts, imageBytes, ...current } = avatar;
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
