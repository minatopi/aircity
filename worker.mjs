import {purgeHistory} from './build-history.mjs';
import { auditEvents, saveAudit, managementApi } from './management.mjs';
import { accountApi, hasSession } from './accounts.mjs';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const runwayDuration = 2350;
function runwayAt(animation, time) {
  if (time < animation.startAt && animation.before) return runwayAt(animation.before,time);
  const t = Math.max(0, Math.min(1, (time - animation.startAt) / runwayDuration));
  return animation.from + ((animation.open ? 1 : 0) - animation.from) * t;
}
async function recoveryFlights(tx,now){
  const active=[];
  for(const [key,plan] of await tx.list({prefix:'flight:'})){
    if(now>plan.end+86400000){await tx.delete(key);continue}
    if(now>=plan.start&&now<plan.end&&plan.kind==='solo')active.push(plan);
  }
  return active;
}
async function currentShuttle(tx,now){
  const job=await tx.get('shuttle');
  if(job?.departed&&!job.returnAt){
    const log=await tx.get('flight:'+job.owner);
    if(log?.kind==='shuttle'&&log.id===job.id&&now>=log.start&&!job.target){
      job.route=log.points;job.target=log.dock;job.approach=log.start;
      job.auto=true;job.end=log.end;await tx.put('shuttle',job);
    }
    if(job.end&&now>=job.end){
      job.returnAt=job.end;job.seats=[];job.updated=now;await tx.put('shuttle',job);
    }
  }
  if(job&&(now-job.updated>1800000||job.returnAt&&now>=job.returnAt+(job.target==='central'?3000:36000))){await tx.delete('shuttle');return null}
  return job??null;
}
async function runwayTimeline(tx, members, now, snapshot) {
  const occupied = new Set([...members.values()].map(peer => peer.runway?.slice(0,-2)).filter(Boolean));
  for(const plan of snapshot?.recoveries??await recoveryFlights(tx,now))occupied.add(plan.dock);
  const shuttle=snapshot?snapshot.shuttle:await currentShuttle(tx,now);
  if(shuttle){
    if(!shuttle.departed||now<shuttle.departed+11000)occupied.add(shuttle.owner);
    if(shuttle.target&&(!shuttle.returnAt||now<shuttle.returnAt+11000))occupied.add(shuttle.target);
    if(now<shuttle.start+11000||shuttle.returnAt)occupied.add('central');

  }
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
    await this.storage.transaction(async tx=>{
      const peers=await tx.list({prefix:'peer:'});
      for(const [id,peer] of peers)if(Date.now()-peer.seen>35000)await tx.delete(id);
      await currentShuttle(tx,Date.now());await recoveryFlights(tx,Date.now());
    });
  }
  async fetch(request) {
    const url = new URL(request.url);
    const action = url.pathname.split('/').at(-1);
    const method = request.method;
    const now = Date.now();
    const logRequest=action==='airlog'&&method==='POST'?await request.json():null;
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
    if(!this.alarmRefresh||now>=this.alarmRefresh){
      await this.storage.setAlarm(now + 60_000);
      this.alarmRefresh=now+15000;
    }
    return this.storage.transaction(async tx => {
      const members = await tx.list({ prefix: 'peer:' });
      for (const [key, member] of members) {
        if (now - member.seen > 35000) {
          members.delete(key);
          await tx.delete(key);
        }
      }
      if(logRequest){
        const {owner,op,plan}=logRequest,key='flight:'+owner;
        const job=await currentShuttle(tx,now);
        const prior=await tx.get(key);
        if(op==='resume'){
          if(prior?.kind==='solo'||prior?.end<=now)await tx.delete(key);
          return json({serverTime:now,plan:prior??null,shuttle:job,runways:await runwayTimeline(tx,members,now)});
        }
        if(op==='finish'){await tx.delete(key);return json({ok:true})}
        if(plan.kind==='shuttle'&&(!job||job.owner!==owner||job.id!==plan.id||job.returnAt||job.target))return json({},409);
        const start=Math.max(now+(op==='detach'?0:3500),plan.kind==='shuttle'?job.departed+10000:0);
        const end=start+Math.round(plan.seconds*1000)+2000;
        await tx.put(key,{owner,kind:plan.kind,id:plan.id,dock:plan.dock,lane:plan.lane,points:plan.points,start,end});
        return json({start,end});
      }
      if(action==='shuttle'&&method==='POST'){
        const p=url.searchParams,owner=p.get('owner'),op=p.get('op');
        let job=await currentShuttle(tx,now);
        const busy=dock=>[...members.values()].some(m=>(m.claim||m.runway)?.startsWith(dock+':'));
        const denied=()=>json({error:'現在この操作はできません。'},409);
        if(op==='call'){
          if(job||busy('central')||busy(owner))return denied();
          job={id:crypto.randomUUID(),owner,start:now,seats:[]};
        }else if(op!=='status'){
          if(!job||job.id!==p.get('id')||job.returnAt||now<job.start+33000)return denied();
          const pilot=job.owner===owner;
          if(op==='board'||op==='leave'){
            if(job.departed)return denied();
            if(op==='leave')job.seats=job.seats.filter(x=>x!==owner);
            else if(!job.seats.includes(owner)){
              if(!pilot&&job.seats.filter(x=>x!==job.owner).length>=3)return denied();
              job.seats.push(owner);
            }
          }else{
            if(!pilot)return json({error:'要請者のみ操縦できます。'},403);
            if(op==='takeoff'){
              if(job.departed||!job.seats.includes(owner))return denied();
              job.departed=now;
            }else if(op==='return'){
              if(job.departed||job.seats.length||busy('central'))return denied();
              job.returnAt=now;job.departed=now;
            }else if(!job.departed||now<job.departed+10000)return denied();
            else if(op==='abort'){
              if(!job.target)return denied();
              delete job.target;delete job.route;delete job.approach;delete job.end;delete job.auto;
              await tx.delete('flight:'+owner);
              job.pose=JSON.parse(p.get('pose'));
             }else if(op==='move'){
              if(job.target)return denied();
              job.pose=JSON.parse(p.get('pose'));
            }
            else if(op==='approach'){
              if(busy(p.get('dock'))||job.target)return denied();
              job.target=p.get('dock');job.approach=now;job.route=JSON.parse(p.get('route')||'null');
              await tx.delete('flight:'+owner);
              const duration=Number(p.get('duration'));
              if(duration>=4&&duration<=7200)job.end=now+Math.round(duration*1000)+2400;
            }else if(op==='land'){
              if(!job.target||now-job.approach<3500)return denied();
              job.seats=[];job.returnAt=now;
            }else return denied();
          }
        }
        if(op!=='status'){job.updated=now;await tx.put('shuttle',job)}

        return json({shuttle:job,serverTime:now,runways:await runwayTimeline(tx,members,now)});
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
        const next = { seen: now, inbox: [], runway,claim:runway||url.searchParams.get('claim')?.slice(0,42) };
        if(member.inbox.length||member.runway!==runway||member.claim!==next.claim||now-member.seen>=8000)
          await tx.put(key, next);
        const snapshot={recoveries:await recoveryFlights(tx,now),shuttle:await currentShuttle(tx,now)};
        members.set(key,next);
        return json({
          peers: [...members.keys()].filter(peer => peer !== key).map(peer => peer.slice(5)), messages: member.inbox,
          world: { serverTime: now, ...snapshot, runways: await runwayTimeline(tx,members,now,snapshot) }
        });
      }
      if (signal && 'peer:' + signal.to !== key) {
        const target = members.get('peer:' + signal.to);
        if (target && target.inbox.length < 64) {
          const message = { from: id, candidate: signal.candidate, description: signal.description };
          const extra = signal.extraCandidates ?? [];
          if (!Array.isArray(extra) || extra.length > 7) return json({},400);
          const batch = [message,...extra.map(candidate=>({from:id,candidate}))];
          if (target.inbox.length + batch.length <= 64 && JSON.stringify([...target.inbox,...batch]).length < 65000) {
            target.inbox.push(...batch);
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

async function dispatch(request, env, url, audit) {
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
    return url.pathname.startsWith('/api/admin/') ? await managementApi(request,env,url,audit) : await accountApi(request, env,audit);
  } catch (error) {
    if(error.storageStatus)return json({error:error.message},error.storageStatus);
    if (error instanceof SyntaxError || /^Missing body|^Body too large/.test(error.message)) {
      return json({ error: 'リクエストが無効です。' }, 400);
    }
    console.error(error);
    if (['/api/invite','/api/invitations','/api/visit'].includes(url.pathname)) {
      if (/no such (column|table)|has no column named/i.test(error.message)) {
        return json({error:'招待用のデータベース更新が必要です。管理者にお知らせください。',code:'INVITE_SCHEMA'},503);
      }
      return json({error:'招待の処理に失敗しました。発行済みの一覧を確認してから再試行してください。'},500);
    }
    return json({ error: '保存サービスに接続できません。' }, 500);
  }
}

export default {
  async scheduled(event,env){await purgeHistory(env.DB)} ,
  async fetch(request, env, context) {
    const url = new URL(request.url);
    if (!/^\/(?:api|rtc)\//.test(url.pathname)) return json({}, 404);
    const origin = request.headers.get('Origin');
    if (origin && !allowedOrigin(origin, env)) {
      return new Response(null, { status: 403, headers: { Vary: 'Origin' } });
    }
    const audit = {};
    const response = request.method === 'OPTIONS'
      ? new Response(null, { status: 204 })
      : await dispatch(request, env, url, audit);
    if (request.method!=='OPTIONS' && url.pathname.startsWith('/api/')) {
      const events=auditEvents(request,response,audit);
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
