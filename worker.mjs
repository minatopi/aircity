import { accountApi, hasSession } from './accounts.mjs';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
export class Room {
  constructor(context, env) {
    this.storage = context.storage;
    this.env = env;
  }
  async alarm() {
    await this.storage.deleteAll();
  }
  async fetch(request) {
    const action = new URL(request.url).pathname.split('/').at(-1);
    const method = request.method;
    const now = Date.now();
    let signal;
    if (action === 'signal' && method === 'POST') {
      const reader = request.body?.getReader();
      if (!reader) return json({}, 400);
      const decoder = new TextDecoder();
      let body = '', size = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 24000) {
          await reader.cancel();
          return json({}, 413);
        }
        body += decoder.decode(value, { stream: true });
      }
      try { signal = JSON.parse(body + decoder.decode()); } catch { return json({}, 400); }
      if (!signal || typeof signal.to !== 'string') return json({}, 400);
    }
    await this.storage.setAlarm(now + 60_000);
    return this.storage.transaction(async tx => {
      const members = await tx.list({ prefix: 'peer:' });
      for (const [key, member] of members) {
        if (now - member.seen > 35000) {
          members.delete(key);
          await tx.delete(key);
        }
      }
      if (action === 'join' && method === 'POST') {
        if (members.size >= 12) return json({}, 409);
        const id = crypto.randomUUID();
        await tx.put('peer:' + id, { seen: now, inbox: [] });
        const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
        if (this.env.TURN_URL && this.env.TURN_USERNAME && this.env.TURN_CREDENTIAL) {
          iceServers.push({ urls: this.env.TURN_URL, username: this.env.TURN_USERNAME, credential: this.env.TURN_CREDENTIAL });
        }
        return json({ id, iceServers });
      }
      const id = request.headers.get('Authorization')?.replace(/^Bearer /, '');
      const key = 'peer:' + id;
      const member = members.get(key);
      if (!member) return json({}, 410);
      if (action === 'leave' && method === 'POST') {
        await tx.delete(key);
        return json({});
      }
      if (action === 'poll' && method === 'GET') {
        await tx.put(key, { seen: now, inbox: [] });
        return json({ peers: [...members.keys()].filter(peer => peer !== key).map(peer => peer.slice(5)), messages: member.inbox });
      }
      if (signal && 'peer:' + signal.to !== key) {
        const target = members.get('peer:' + signal.to);
        if (target && target.inbox.length < 64) {
          const message = { from: id, candidate: signal.candidate, description: signal.description };
          if (JSON.stringify([...target.inbox, message]).length < 65000) {
            target.inbox.push(message);
            await tx.put('peer:' + signal.to, target);
          }
        }
        return json({});
      }
      return json({}, 404);
    });
  }
}
function allowedOrigin(origin, env) {
  return origin && (env.FRONTEND_ORIGINS || '').split(',').some(value => value.trim() === origin);
}

async function dispatch(request, env, url) {
  if (url.pathname.startsWith('/rtc/')) {
    if (request.method === 'POST' && url.pathname === '/rtc/join' && !await hasSession(request, env)) {
      return json({ error: 'ログインしてください。' }, 401);
    }
    const room = url.searchParams.get('room') || 'commons';
    if (!/^[a-zA-Z0-9_-]{1,48}$/.test(room)) return json({}, 400);
    return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(request);
  }
  try {
    return await accountApi(request, env);
  } catch (error) {
    if (error instanceof SyntaxError || /^Missing body|^Body too large/.test(error.message)) {
      return json({ error: 'リクエストが無効です。' }, 400);
    }
    console.error(error);
    return json({ error: '保存サービスに接続できません。' }, 500);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!/^\/(?:api|rtc)\//.test(url.pathname)) return json({}, 404);
    const origin = request.headers.get('Origin');
    if (origin && !allowedOrigin(origin, env)) {
      return new Response(null, { status: 403, headers: { Vary: 'Origin' } });
    }
    const response = request.method === 'OPTIONS'
      ? new Response(null, { status: 204 })
      : await dispatch(request, env, url);
    const headers = new Headers(response.headers);
    headers.append('Vary', 'Origin');
    if (origin) {
      headers.set('Access-Control-Allow-Origin', origin);
      if (request.method === 'OPTIONS') {
        headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        headers.set('Access-Control-Max-Age', '600');
      }
    }
    return new Response(response.body, { status: response.status, headers });
  }
};
