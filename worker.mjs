import { auditEvents, saveAudit, managementApi } from './management.mjs';
import { accountApi, hasSession } from './accounts.mjs';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const runwayDuration = 2350;
function runwayAt(animation, time) {
  if (time < animation.startAt && animation.before) return runwayAt(animation.before,time);
  const t = Math.max(0, Math.min(1, (time - animation.startAt) / runwayDuration));
  return animation.from + ((animation.open ? 1 : 0) - animation.from) * t;
}
async function runwayTimeline(tx, members, now) {
  const occupied = new Set([...members.values()].map(peer => peer.runway?.slice(0,-2)).filter(Boolean));
  const timeline = new Map(await tx.get('world:runways') || []);
  let changed = false;
  for (const dock of new Set([...timeline.keys(), ...occupied])) {
    const prior = timeline.get(dock);
    const open = occupied.has(dock);
    if (prior?.open !== open) {
      if (prior?.startAt > now && prior.before?.open === open) timeline.set(dock,prior.before);
      else {
        const startAt = now + 900;
        const before = prior ? { startAt: prior.startAt, from: prior.from, open: prior.open } : undefined;
        timeline.set(dock, { open, startAt, from: prior ? runwayAt(prior,startAt) : 0, before });
      }
      changed = true;
    } else if (!open && now >= prior.startAt + runwayDuration + 1600) {
      timeline.delete(dock);
      changed = true;
    }
  }
  if (changed) await tx.put('world:runways', [...timeline]);
  return [...timeline];
}
export class Room {
  constructor(context, env) {
    this.storage = context.storage;
    this.env = env;
  }
  async alarm() {
    await this.storage.deleteAll();
  }
  async fetch(request) {
    const url = new URL(request.url);
    const action = url.pathname.split('/').at(-1);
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
      if (action === 'camera' && url.hostname === 'aircity.internal' && method === 'GET') {
        const players = [...members.entries()].filter(([,member]) => member.position && now-member.seen<6000)
          .map(([id,member]) => ({id:id.slice(5,13),position:member.position}));
        return json({players,time:now});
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
        members.delete(key);
        await runwayTimeline(tx,members,now);
        return json({});
      }
      if (action === 'poll' && method === 'GET') {
        const claim = url.searchParams.get('runway') || '';
        const runway = /^[a-z0-9-]{1,38}:[01]$/.test(claim) ? claim : null;
        const string = url.searchParams.get('pose');
        const position = string?.split(',').map(Number);
        const publicPosition = position?.length === 4 && position.every(Number.isFinite) &&
          position[1] >= -5 && position[1] <= 95 &&
          [[0,0,106],[-180,0,35],[180,0,35]].some(([x,z,r]) => Math.hypot(position[0]-x,position[2]-z)<r);
        const next = { seen: now, inbox: [], runway, position: publicPosition ? position : null };
        await tx.put(key, next);
        members.set(key,next);
        return json({
          peers: [...members.keys()].filter(peer => peer !== key).map(peer => peer.slice(5)), messages: member.inbox,
          world: { serverTime: now, runways: await runwayTimeline(tx,members,now) }
        });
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
  if (url.pathname.startsWith('/api/admin/')) return managementApi(request,env,url);
  if (url.pathname.startsWith('/rtc/')) {
    if (!/^\/rtc\/(join|poll|signal|leave)$/.test(url.pathname)) return json({},404);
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
  async fetch(request, env, context) {
    const url = new URL(request.url);
    if (!/^\/(?:api|rtc)\//.test(url.pathname)) return json({}, 404);
    const origin = request.headers.get('Origin');
    if (origin && !allowedOrigin(origin, env)) {
      return new Response(null, { status: 403, headers: { Vary: 'Origin' } });
    }
    const response = request.method === 'OPTIONS'
      ? new Response(null, { status: 204 })
      : await dispatch(request, env, url);
    if (request.method!=='OPTIONS' && url.pathname.startsWith('/api/')) {
      const events=auditEvents(request,response);
      if(events.length && context) context.waitUntil(saveAudit(env,events)
        .catch(error=>console.error('Axiom audit:',error.message)));
    }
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
