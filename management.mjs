import { messageText, notification, reportThread } from './inbox.mjs';
import { accessState, digest, equal, passwordHash, read } from './accounts.mjs';
const categories = new Set(['auth','error','settings','register','delete']);
const send = (data,status=200) => Response.json(data,{status,headers:{'Cache-Control':'no-store'}});
function options(env) {
  const host=env.AXIOM_EDGE || 'us-east-1.aws.edge.axiom.co';
  const dataset=env.AXIOM_DATASET || 'aircity';
  if (!['us-east-1.aws.edge.axiom.co','eu-central-1.aws.edge.axiom.co'].includes(host) || !/^[a-zA-Z0-9_-]+$/.test(dataset)) {
    throw new Error('Invalid Axiom configuration');
  }
  return {host,dataset};
}
export function auditEvents(request,response,audit = {}) {
  const {pathname} = new URL(request.url);
  const action = /^\/api\/(login|logout|register|account\/delete|dome|invite|avatar|report|reports\/[a-f0-9-]+|admin\/(?:session|logout|users\/[a-f0-9-]+|bans(?:\/[a-f0-9-]+)?|reports\/[a-f0-9-]+|settings))$/.exec(pathname)?.[1];
  if (!action || !['POST','PUT','DELETE','PATCH'].includes(request.method)) return [];
  const data={action,status:response.status,method:request.method,username:audit.username || null};
  if (response.status>=400) return [{...data,category:'error'}];
  let category='settings';
  if (['login','logout','admin/session','admin/logout'].includes(action)) category='auth';
  if (action==='register') category='register';
  if (action==='account/delete') category='delete';
  return [{...data,category}];
}
export async function saveAudit(env,events) {
  if (!events.length || !(env.AXIOM_INGEST_TOKEN || env.AXIOM_TOKEN)) return;
  const {host,dataset}=options(env);
  const response=await fetch('https://' + host + '/v1/ingest/' + encodeURIComponent(dataset),{
    method:'POST',headers:{
      Authorization:'Bearer ' + (env.AXIOM_INGEST_TOKEN || env.AXIOM_TOKEN),
      'Content-Type':'application/json'
    },
    body:JSON.stringify(events.map(event=>({...event,_time:new Date().toISOString()})))
  });
  if (!response.ok) throw new Error('Axiom ingest status ' + response.status);
}
async function signature(env,id) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw',encoder.encode(env.ADMIN_SESSION_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const bytes = await crypto.subtle.sign('HMAC',key,encoder.encode(id));
  return Array.from(new Uint8Array(bytes),value=>value.toString(16).padStart(2,'0')).join('');
}
const denied = () => send({error:'操作する権限がありません。'},403);
const bad = () => send({error:'入力内容を確認してください。'},400);
const ident = /^[a-f0-9-]{36}$/;
const farFuture = 253402300799000;
const permissions = ['users','bans','reports','settings','logs'];
const accessKeys = ['maintenance','loginClosed','registerClosed'];
function bounded(value,size) {return typeof value==='string' && value.length<=size;}
export async function managementApi(request,env,url,audit = {}) {
  const action=url.pathname.slice('/api/admin/'.length), method=request.method, now=Date.now();
  if (typeof env.ADMIN_SESSION_SECRET !== 'string' || !env.ADMIN_SESSION_SECRET.trim()) {
    return send({error:'接続先の Worker に ADMIN_SESSION_SECRET がありません。',code:'ADMIN_SECRET_MISSING'},503);
  }
  if (new TextEncoder().encode(env.ADMIN_SESSION_SECRET.trim()).length < 32) {
    return send({error:'ADMIN_SESSION_SECRET が短すぎます。32バイト以上のランダムな値を設定してください。',code:'ADMIN_SECRET_SHORT'},503);
  }
  if (action==='session' && method==='POST' && !env.ADMIN_FULL_PASSWORD && !env.ADMIN_PASSWORD && !env.ADMIN_VIEW_PASSWORD) {
    return send({error:'Worker に管理用固定パスワードが設定されていません。',code:'ADMIN_PASSWORD_MISSING'},503);
  }
  const q=(sql,...args)=>env.DB.prepare(sql).bind(...args);
  if (action==='session' && method==='POST') {
    const client='admin:'+await digest(request.headers.get('CF-Connecting-IP') || 'local');
    const window=Math.floor(now/900000);
    const attempt=await q('INSERT INTO auth_limits VALUES(?,?,1) ON CONFLICT(client) DO UPDATE SET hits=CASE WHEN window=excluded.window THEN hits+1 ELSE 1 END, window=excluded.window RETURNING hits',client,window).first();
    if (attempt.hits>5) return send({error:'時間をおいて再試行してください。'},429);
    const {name,password,fixed}=await read(request,4096);
    if (!bounded(name,128)||!bounded(password,1024)||!bounded(fixed,512)||!name.trim()||!password||!fixed) return bad();
    const full=env.ADMIN_FULL_PASSWORD || env.ADMIN_PASSWORD;
    const mode=full && equal(await digest(fixed),await digest(full))?'full':
      env.ADMIN_VIEW_PASSWORD && equal(await digest(fixed),await digest(env.ADMIN_VIEW_PASSWORD))?'view':null;
    const row=await q('SELECT id,salt,password_hash FROM users WHERE name=?',name.trim()).first();
    const hash=await passwordHash(password,row?.salt || 'unknown-admin');
    const state=row && await accessState(env.DB,request,row.id);
    if (!mode || !row || !equal(hash,row.password_hash) || state.banned) return send({error:'認証情報を確認してください。'},401);
    audit.username=name.trim();
    const id=crypto.randomUUID();
    await env.DB.batch([q('DELETE FROM auth_limits WHERE client=?',client),
      q('DELETE FROM admin_sessions WHERE expires<=?',now),q('INSERT INTO admin_sessions VALUES (?,?,?,?)',id,row.id,mode,now+28800000)]);
    return send({token:id+'.'+await signature(env,id),mode});
  }
  const token=/^Bearer ([a-f0-9-]{36})\.([a-f0-9]{64})$/.exec(request.headers.get('Authorization')||'');
  if (!token || !equal(token[2],await signature(env,token[1]))) return send({error:'管理画面にログインしてください。'},401);
  const actor=await q('SELECT s.uid,s.mode,u.name,m.permissions FROM admin_sessions s JOIN users u ON u.id=s.uid LEFT JOIN moderation_users m ON m.uid=s.uid WHERE s.id=? AND s.expires>?',token[1],now).first();
  if (!actor || (await accessState(env.DB,request,actor.uid)).banned) return send({error:'管理セッションが終了しました。'},401);
  audit.username=actor.name;
  const grants=JSON.parse(actor.permissions || '{}');
  const access=(key,write=false)=>actor.mode==='full' || grants[key]==='write' || (!write && grants[key]==='read');
  if (action==='logout' && method==='POST') {
    await q('DELETE FROM admin_sessions WHERE id=?',token[1]).run();
    return send({});
  }
  if (action==='profile' && method==='GET') return send({
    name:actor.name,mode:actor.mode, access:Object.fromEntries(permissions.map(key=>[key,access(key,true)?'write':access(key)?'read':'none']))
  });
  if (action==='dashboard' && method==='GET') {
    const row=await q("SELECT (SELECT count(*) FROM users) AS users,(SELECT count(*) FROM moderation_users WHERE banned_until>?) AS banned,(SELECT count(*) FROM moderation_ip WHERE until_at>?) AS ip,(SELECT count(*) FROM moderation_reports WHERE state='open') AS reports",now,now).first();
    return send(row);
  }
  if (action==='history' && method==='GET') {
    if (!access('logs')) return denied();
    const kind=url.searchParams.get('kind') || '';
    if (kind && !['takeoff','landing','dome'].includes(kind)) return bad();
    const hours=Math.min(168,Math.max(1,Number(url.searchParams.get('hours')) || 24));
    const history=await q("SELECT id,actor_name AS user,kind,origin,destination,lane,created_at AS time FROM travel_history WHERE created_at>=? AND (?='' OR kind=?) ORDER BY created_at DESC LIMIT 150",now-hours*3600000,kind,kind).all();
    return send({rows:history.results});
  }
  const resource=action.split('/')[0];
  if (!permissions.includes(resource)) return send({},404);
  if (!access(resource,method!=='GET')) return denied();
  if (action==='users' && method==='GET') {
    const search=(url.searchParams.get('q') || '').slice(0,64);
    const rows=await q("SELECT u.id,u.name,u.slot,COALESCE(m.role,'member') AS role,COALESCE(m.badge,0) AS badge,COALESCE(m.banned_until,0) AS bannedUntil,COALESCE(m.permissions,'{}') AS permissions FROM users u LEFT JOIN moderation_users m ON u.id=m.uid WHERE instr(lower(u.name),lower(?))>0 ORDER BY u.slot DESC LIMIT 100",search).all();
    return send({users:rows.results.map(row=>({...row,permissions:JSON.parse(row.permissions)}))});
  }
  if (resource==='users' && method==='PUT') {
    const id=action.split('/')[1];
    const body=await read(request,4096);
    if (!ident.test(id || '') || !['member','admin','developer'].includes(body.role) || typeof body.badge!=='boolean' ||
      !Number.isSafeInteger(body.bannedUntil) || body.bannedUntil<0 || body.bannedUntil>farFuture) return bad();
    const target=await q('SELECT u.id,m.role,m.permissions,m.banned_until FROM users u LEFT JOIN moderation_users m ON m.uid=u.id WHERE u.id=?',id).first();
    if (!target) return send({},404);
    // Only full sessions can delegate or change roles.
    const role=actor.mode==='full' ? body.role : target.role || 'member';
    const newGrants=actor.mode==='full' ? Object.fromEntries(permissions.map(key=>[key,['read','write'].includes(body.permissions?.[key])?body.permissions[key]:'none'])) : JSON.parse(target.permissions || '{}');
    if (id===actor.uid && body.bannedUntil>now) return bad();
    await q('INSERT INTO moderation_users(uid,role,badge,banned_until,permissions) VALUES(?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET role=excluded.role,badge=excluded.badge,banned_until=excluded.banned_until,permissions=excluded.permissions',id,role,+body.badge,body.bannedUntil,JSON.stringify(newGrants)).run();
    return send({});
  }
  if (action==='bans' && method==='GET') {
    const [users,ip]=await env.DB.batch([
      q('SELECT u.name,u.id,m.banned_until AS untilAt FROM moderation_users m JOIN users u ON u.id=m.uid WHERE m.banned_until>? ORDER BY m.banned_until LIMIT 100',now),
      q('SELECT ip_hash AS id,until_at AS untilAt FROM moderation_ip WHERE until_at>? ORDER BY until_at LIMIT 100',now)
    ]);
    return send({users:users.results,ip:ip.results});
  }
  if (action==='bans' && method==='POST') {
    const {ip,untilAt}=await read(request,2048);
    if (!bounded(ip,45) || !/^(?:(?:\d{1,3}\.){3}\d{1,3}|[0-9a-f:]+:[0-9a-f:]+)$/i.test(ip) || !Number.isSafeInteger(untilAt)||untilAt<=now||untilAt>farFuture) return bad();
    await q('INSERT INTO moderation_ip VALUES(?,?) ON CONFLICT(ip_hash) DO UPDATE SET until_at=excluded.until_at',await digest(ip),untilAt).run();
    return send({});
  }
  if (resource==='bans' && method==='DELETE') {
    const id=action.split('/')[1];
    if (/^[a-f0-9]{64}$/.test(id || '')) await q('DELETE FROM moderation_ip WHERE ip_hash=?',id).run();
    else if (ident.test(id || '')) await q('UPDATE moderation_users SET banned_until=0 WHERE uid=?',id).run();
    else return bad();
    return send({});
  }
  if (action==='reports' && method==='GET') {
    const rows=await q('SELECT r.id,r.note,r.state,r.created_at AS time,a.name AS reporter,b.name AS target FROM moderation_reports r LEFT JOIN users a ON a.id=r.reporter LEFT JOIN users b ON b.id=r.target ORDER BY r.created_at DESC LIMIT 100').all();
    return send({reports:rows.results});
  }
  if (resource==='reports' && ['GET','POST'].includes(method)) {
    const thread = await reportThread(q,action.split('/')[1],null);
    if (!thread) return send({error:'通報が見つかりません。'},404);
    if (method==='GET') return send(thread.details);
    const {body}=await read(request,4096);
    const text=messageText(body,400);
    if (!text) return bad();
    const statements=[q("INSERT INTO report_replies(report_id,sender,body,created_at) VALUES(?,'moderator',?,?)",
      thread.details.id,text,now)];
    if (thread.owner) statements.push(notification(q,thread.owner,crypto.randomUUID(),'report','管理者から通報への返信',thread.details.id,now));
    await env.DB.batch(statements);
    return send({});
  }
  if (resource==='reports' && method==='PUT') {
    const id=action.split('/')[1],{state}=await read(request,1024);
    if (!ident.test(id || '') || !['open','closed'].includes(state)) return bad();
    await q('UPDATE moderation_reports SET state=? WHERE id=?',state,id).run();
    return send({});
  }
  if (action==='settings' && method==='GET') {
    const row=await q("SELECT value FROM moderation_config WHERE name='access'").first();
    return send(JSON.parse(row?.value || '{}'));
  }
  if (action==='settings' && method==='PUT') {
    const data=await read(request,2048);
    if (!accessKeys.every(key=>typeof data[key]==='boolean') || !bounded(data.message,300)) return bad();
    const value=Object.fromEntries([...accessKeys,'message'].map(key=>[key,data[key]]));
    await q("INSERT INTO moderation_config VALUES('access',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",JSON.stringify(value)).run();
    return send({});
  }
  if (action==='logs' && method==='GET') return logs(env,url);
  return send({},404);
}

async function logs(env,url) {
  if (!env.AXIOM_QUERY_TOKEN) return send({error:'Axiom の読み取りトークンが未設定です。'},503);
  const category=url.searchParams.get('category');
  if (category && !categories.has(category)) return send({},400);
  try {
    const {host,dataset}=options(env);
    const response=await fetch('https://'+host+'/v1/query/_apl?format=tabular',{
      method:'POST',headers:{Authorization:'Bearer '+env.AXIOM_QUERY_TOKEN,'Content-Type':'application/json'},
      body:JSON.stringify({
        apl:"['"+dataset+"'] | where action != 'request' and method != 'GET' and method != 'HEAD'"+(category?" | where category == '"+category+"'":"")+
          ' | sort by _time desc | limit 100',
        startTime:new Date(Date.now()-Math.min(168,Math.max(1,Number(url.searchParams.get('hours')) || 24))*3600000).toISOString(),endTime:new Date().toISOString()
      })
    });
    if (!response.ok) return send({error:'Axiom の検索に失敗しました（HTTP '+response.status+'）。'},502);
    const {tables}=await response.json();
    const table=tables?.[0];
    const names=table?.fields?.map(field=>field.name) || [];
    const rows=(table?.columns?.[0] || []).map((_,i)=>Object.fromEntries(names.map((name,j)=>[name,table.columns[j]?.[i]])));
    return send({rows:rows.map(({_time,category,action,status,method,username})=>({_time,category,action,status,method,username}))});
  } catch { return send({error:'Axiom に接続できません。'},502); }
}
