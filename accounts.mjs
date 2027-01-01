import {encodeDome,decodeDome,unpackUpload} from './block-storage.mjs';
import {saveRevision,listRevisions,restoreItems,historyStep} from './build-history.mjs';
import { storeAssets, getAsset, removeAssets, geometry } from './external.mjs';
import { messagesSql, notificationsSql, inboxApi, notification } from './inbox.mjs';
import { validAvatarSettings } from './validate-avatar.mjs';
import { clientAvatar, imageUrl, uploadDriveImage, storeImages } from './imgbb.mjs';
const encoder = new TextEncoder();
const uuid = /^[a-f0-9-]{36}$/;
const json = (data, status = 200, headers = {}) => Response.json(data, {
  status, headers: { 'Cache-Control': 'no-store', ...headers }
});
const error = (message, status = 400, code) => json({ error: message, ...(code ? { code } : {}) }, status);
const day = 86400000;
const railTools=new Set(['rail-both','rail-right','rail-corner']);
const objects = new Set(['sign','door','locked-door','orb', 'bench', 'tree', 'lamp', 'block', 'glass', 'stairs', 'planter', 'table', 'pillar', 'beacon', 'sofa']);

// Only the public first page is reusable. Never cache account-specific rows.
const directoryCache=new WeakMap();
const readyInvites=new WeakSet();
async function ensureInvites(db){
  if(readyInvites.has(db))return;
  const columns=async()=>new Set((await db.prepare("SELECT name FROM pragma_table_info('invites')").bind().all()).results.map(r=>r.name));
  const present=await columns();
  if(!present.size)await db.prepare('CREATE TABLE IF NOT EXISTS invites(token TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id),expires INTEGER NOT NULL)').bind().run();
  const fields={can_edit:'INTEGER NOT NULL DEFAULT 0',delivered:'INTEGER NOT NULL DEFAULT 0',starts:'INTEGER NOT NULL DEFAULT 0',enabled:'INTEGER NOT NULL DEFAULT 1',can_land:'INTEGER NOT NULL DEFAULT 1',daily_from:'INTEGER NOT NULL DEFAULT 0',daily_to:'INTEGER NOT NULL DEFAULT 1440',recipient:'TEXT'};
  for(const [name,type] of Object.entries(fields)){
    if(present.has(name))continue;
    try{await db.prepare('ALTER TABLE invites ADD COLUMN '+name+' '+type).bind().run()}
    catch(e){if(!(await columns()).has(name))throw e}
  }
  if(!present.has('recipient'))await db.prepare('CREATE INDEX IF NOT EXISTS invites_recipient ON invites(recipient)').bind().run();
  readyInvites.add(db);
}
export function validObjects(items,drive=[]) {
  const tools=new Set(drive.filter(f=>f.kind==='obj'&&f.toolId).map(f=>'tool:'+f.toolId));
  return Array.isArray(items) && items.every(item =>
    item && (item.type==='sign' ? typeof item.text==='string'&&item.text.length<=40&&!!item.text.trim()&&!/[\x00-\x1f\x7f]/.test(item.text) : item.text===undefined) &&
    (item.type!=='locked-door'||uuid.test(item.lockId??'')) &&
    (item.fence===undefined||(['block','glass','stairs'].includes(item.type)&&[0,1,2,3].includes(item.fence))) && (objects.has(item.type)||tools.has(item.type)) && (item.alwaysOn === undefined || (item.type === 'lamp' && typeof item.alwaysOn === 'boolean')) && Number.isFinite(item.x) && Number.isFinite(item.z) &&
    (Math.hypot(item.x,item.z)<=25||Math.hypot(Math.abs(item.x)+.5,Math.abs(item.z)+.5,((item.y??0)+1)/.77)<=34) && (item.y === undefined || (Number.isInteger(item.y) && (item.y >= 0 || item.y>=-4 && item.y<=-2 && item.x>=-12 && item.x<=3 && item.z>=10 && item.z<=21) && item.y <= 15)) && Number.isFinite(item.angle) && Math.abs(item.angle) <= 7);
}

export async function read(request, max = 8_200_000) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error('Missing body');
  const decoder = new TextDecoder();
  let value = '', size = 0;
  while (true) {
    const { value: bytes, done } = await reader.read();
    if (done) break;
    size += bytes.length;
    if (size > max) {
      await reader.cancel();
      throw new Error('Body too large');
    }
    value += decoder.decode(bytes, { stream: true });
  }
  return JSON.parse(value + decoder.decode());
}
const hex = bytes => Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
export const digest = async text => hex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
export async function passwordHash(password, salt) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations: 100000
  }, key, 256));
}
export function equal(a, b) {
  let mismatch = a.length ^ b.length;
  for (let n = 0; n < a.length; n++) mismatch |= a.charCodeAt(n) ^ b.charCodeAt(n);
  return mismatch === 0;
}
const quota=1048576;
function avatarSize(config){
  return config ? encoder.encode(config).length+Object.values(JSON.parse(config).imageBytes??{}).reduce((sum,n)=>sum+n,0) : 0;
}
function validDrive(files){
  if(!Array.isArray(files)||files.length>256)return false;
  const folders=new Set(['/']),names=new Set();
  const ids=new Set(),labels=new Set();
  let models=0;
  for(const f of files){
    if(!f||typeof f.path!=='string'||f.path.length>180||!/^\/[^\\\x00-\x1f]+$/u.test(f.path)||names.has(f.path)||
      f.path.slice(1).split('/').some(p=>!p.trim()||p==='.'||p==='..')||!['dir','obj','text','layout','binary'].includes(f.kind))return false;
    if(f.path==='/OBJ'&&f.kind!=='dir'||f.path.startsWith('/OBJ/')&&(f.kind!=='obj'||!f.toolId||!/^\/OBJ\/[^/]+\.obj$/i.test(f.path)))return false;
    names.add(f.path);
    if(f.kind==='dir'){if(f.remote||f.text!==undefined)return false;folders.add(f.path)}
    const remote=f.text===undefined&&typeof f.remote==='string'&&uuid.test(f.remote);
    if(f.kind!=='dir'&&!remote&&typeof f.text!=='string')return false;
    if(!remote&&f.kind==='binary'&&(!/^[A-Za-z0-9+/]*={0,2}$/.test(f.text)||f.text.length%4))return false;
    if(f.toolId!==undefined){
      if(f.kind!=='obj'||typeof f.toolId!=='string'||!uuid.test(f.toolId)||ids.has(f.toolId)||typeof f.label!=='string'||!f.label.trim()||f.label.length>32||labels.has(f.label.toLowerCase()))return false;
      ids.add(f.toolId);labels.add(f.label.toLowerCase());
    }
    if(f.kind==='obj' && (++models>32||![f.x,f.y,f.z,f.scale,f.angle].every(Number.isFinite)||f.scale<.1||f.scale>8||f.y<0||
       Math.hypot(Math.hypot(f.x,f.z)+f.scale*.71,(f.y+f.scale)/.77)>33.5||(!remote&&!/^\s*f\s/m.test(f.text))))return false;
  }
  return files.every(f=>folders.has(f.path.slice(0,f.path.lastIndexOf('/'))||'/'));
}
function publicDome(row) {
  const dome = decodeDome(row.dome);
  delete dome.vault;
  if(Array.isArray(dome.toolOrder)&&!dome.railLayout){
    dome.toolOrder=dome.toolOrder.filter(k=>!railTools.has(k));
    dome.toolOrder.splice(1,0,...railTools);
  }
  const supported=type=>objects.has(type)||type?.startsWith('tool:');
  if(dome.objects)dome.objects=dome.objects.filter(o=>supported(o.type));
  const selectable=type=>railTools.has(type)||supported(type);
  if(dome.toolOrder)dome.toolOrder=dome.toolOrder.filter(selectable);
  if(dome.shortcuts)dome.shortcuts=Object.fromEntries(Object.entries(dome.shortcuts).filter(([,type])=>selectable(type)));
  for(const key of Object.keys(dome)){
    if(!['buildVersion','floorColor','floorImage','title','accent','transparent','lights','gravity','objects','drive','toolOrder','shortcuts','driveVersion','sharedTools','tools','avatarBytes'].includes(key))delete dome[key];
  }
  return { localBytes:encoder.encode(row.dome).length,id: row.id, name: row.name, slot: row.slot, title: '', accent: 'violet', ...dome };
}
function profile(row) {
  return {
    dome: {...publicDome(row),avatarBytes:avatarSize(row.avatar_config)},
    avatar: row.avatar_config ? row.avatar_version : null,
    starter: 'pilot-' + row.slot
  };
}

async function sessionHash(request) {
  const raw = /^Bearer ([a-f0-9-]{36})$/.exec(request.headers.get('Authorization') || '')?.[1];
  return raw ? digest(raw) : '';
}

export async function accessState(db,request,id) {
  if (!await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='moderation_config'").bind().first()) return {};
  const now=Date.now(), ip=await digest(request.headers.get('CF-Connecting-IP') || 'local');
  const rows=await db.batch([
    db.prepare('SELECT role,banned_until FROM moderation_users WHERE uid=?').bind(id || ''),
    db.prepare('SELECT 1 FROM moderation_ip WHERE ip_hash=? AND until_at>?').bind(ip,now),
    db.prepare("SELECT value FROM moderation_config WHERE name='access'").bind()
  ]);
  const rule=rows[0].results[0];
  return {...JSON.parse(rows[2].results[0]?.value || '{}'),
    banned:!!rows[1].results.length || (rule?.banned_until ?? 0)>now,
    bypass:['admin','developer'].includes(rule?.role)};
}

export async function hasSession(request, env) {
  const token = await sessionHash(request);
  if (!token) return false;
  const row = await env.DB.prepare('SELECT uid FROM sessions WHERE token=? AND expires>?').bind(token,Date.now()).first();
  if (!row) return false;
  const state=await accessState(env.DB,request,row.uid);
  return !state.banned && (!state.maintenance || state.bypass);
}

export async function accountApi(request, env, audit = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const db = env.DB;
  const query = (sql, ...args) => db.prepare(sql).bind(...args);
  const now = Date.now();
  const token = await sessionHash(request);
  const identityOnly = ['/api/visit','/api/domes','/api/messages','/api/notifications','/api/airlog','/api/shuttle'].includes(path);
  const columns = identityOnly ? 'users.id,users.name' : 'users.*';
  const me = token ? await query('SELECT '+columns+' FROM sessions JOIN users ON users.id=sessions.uid WHERE token=? AND expires>?', token, now).first() : null;
  if (me) audit.username = me.name;
  if (me && !['/api/logout','/api/account/delete'].includes(path)) {
    const access=await accessState(db,request,me.id);
    if (access.banned) return error('このアカウントは利用制限中です。',403);
    if (access.maintenance && !access.bypass) return error(access.message || 'メンテナンス中です。',503);
  }
  if (method === 'POST' && ['/api/register', '/api/login'].includes(path)) {
    const client = request.headers.get('CF-Connecting-IP') || 'local';
    const window = Math.floor(now / 60000);
    const limit = await query('INSERT INTO auth_limits VALUES (?, ?, 1) ON CONFLICT(client) DO UPDATE SET hits=CASE WHEN window=excluded.window THEN hits+1 ELSE 1 END, window=excluded.window RETURNING hits', await digest(client), window).first();
    if (limit.hits > 12) return error('時間をおいて再試行してください。', 429);
    const { name, password, device } = await read(request, 2048);
    const register = path.endsWith('/register');
    const nameLength = typeof name === 'string' ? Array.from(name.trim()).length : 0;
    if (nameLength < 1 || (register && nameLength > 30)) {
      return error(register ? 'ユーザー名は1〜30文字です。' : 'ユーザー名を入力してください。');
    }
    if (typeof password !== 'string' || Array.from(password).length < (register ? 5 : 1)) {
      return error(register ? 'パスワードは5文字以上です。' : 'パスワードを入力してください。');
    }
    let row = await query('SELECT * FROM users WHERE name=?', name.trim()).first();
    const access=await accessState(db,request,row?.id);
    if (register && (access.banned || access.maintenance || access.registerClosed)) {
      return error(access.message || '現在この操作は停止中です。',503);
    }
    if (register) {
      if (row) return error('そのユーザー名は使用されています。', 409);
      const id = crypto.randomUUID(), salt = crypto.randomUUID();
      const ipHash = client === 'local' ? null : await digest('registration-ip:' + client);
      const deviceHash = typeof device === 'string' && uuid.test(device)
        ? await digest('registration-device:' + device) : null;
      try {
        row = await query('INSERT INTO users(id,name,salt,password_hash,signup_ip,signup_device) VALUES(?,?,?,?,?,?) ON CONFLICT(name) DO NOTHING RETURNING *',
          id, name.trim(), salt, await passwordHash(password, salt), ipHash, deviceHash).first();
      } catch (cause) {
        if (String(cause.message).includes('registration_limit_reached')) {
          return error('この端末またはネットワークからの登録が上限に達しました。', 429);
        }
        throw cause;
      }
      if (!row) return error('そのユーザー名は使用されています。', 409);
    } else {
      const hash = await passwordHash(password, row?.salt || 'unknown-account');
      if (!row || !equal(hash, row.password_hash)) return error('ユーザー名またはパスワードが違います。', 401);
      audit.username = row.name;
      if (access.banned) return error('このアカウントは利用制限中です。',403);
      if (!access.bypass && (access.maintenance || access.loginClosed)) return error(access.message || '現在ログインを停止しています。',503);
    }
    audit.username = row.name;
    const session = crypto.randomUUID();
    await db.batch([
      query('DELETE FROM sessions WHERE expires<=? OR token=?', now, token),
      query('DELETE FROM auth_limits WHERE window<?', window - 60),
      query('INSERT INTO sessions VALUES (?,?,?)', await digest(session), row.id, now + 14 * day)
    ]);
    return json({ token: session, ...profile(row) });
  }
  if (method === 'GET' && path === '/api/me') return json(me ? profile(me) : null);
  if(me&&path==='/api/floor-image'&&method==='POST'){
    if(!env.IMGBB_API_KEY?.trim())return error('床画像の保存には IMGBB_API_KEY が必要です。',503);
    const {image}=await read(request,3000000);
    if(typeof image!=='string'||!image.startsWith('/9j/')||!/^[A-Za-z0-9+/]+=*$/.test(image))return error('床画像の形式が無効です。');
    try{return json({url:await uploadDriveImage(env.IMGBB_API_KEY.trim(),image)})}
    catch{return error('床画像を保存できません。',502)}
  }
  if(me&&path==='/api/build-door'&&method==='POST'){
    const {op,id,password}=await read(request,1024);
    if(typeof password!=='string'||password.length<4||password.length>128)return error('ドア専用のパスワードを4～128文字で入力してください。');
    const limit=await query('INSERT INTO auth_limits VALUES (?, ?, 1) ON CONFLICT(client) DO UPDATE SET hits=CASE WHEN window=excluded.window THEN hits+1 ELSE 1 END, window=excluded.window RETURNING hits',await digest('door:'+me.id),Math.floor(now/60000)).first();
    if(limit.hits>12)return error('少し待ってから再試行してください。',429);
    await query('CREATE TABLE IF NOT EXISTS build_doors(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,salt TEXT NOT NULL,secret TEXT NOT NULL)').run();
    if(op==='create'){
      const lockId=crypto.randomUUID(),salt=crypto.randomUUID();
      await query('INSERT INTO build_doors VALUES(?,?,?,?)',lockId,me.id,salt,await passwordHash(password,salt)).run();
      return json({lockId});
    }
    if(op!=='open'||!uuid.test(id??''))return error('ドアが無効です。');
    const lock=await query('SELECT salt,secret FROM build_doors WHERE id=?',id).first();
    if(!lock||!equal(await passwordHash(password,lock.salt),lock.secret))return error('パスワードが違います。',403);
    return json({ok:true});
  }
  if(me&&path==='/api/asset'&&method==='GET'){
    const text=await getAsset(JSON.parse(me.dome),url.searchParams.get('id'),false,env);
    return text===null?error('ファイルがありません。',404):json({text});
  }
  if(me&&['/api/invite','/api/invitations','/api/visit'].includes(path))await ensureInvites(db);
  const invite = url.searchParams.get('invite');
  if (['GET','PUT'].includes(method) && path === '/api/visit' && uuid.test(invite || '')) {
    if (!me) return error('ログインしてください。', 401);
    const preview=method==='GET'&&url.searchParams.has('preview');
    const fields=method==='GET'&&url.searchParams.has('permission')?'users.id':preview
      ? "users.id,users.name,users.slot,CASE WHEN json_extract(users.dome,'$.transparent')=1 THEN users.dome ELSE json_remove(users.dome,'$.objects','$.placementCount','$.vault','$.drive','$.floorImage','$.toolOrder','$.shortcuts') END AS dome"
      : 'users.*';
    const row = await query('SELECT '+fields+', invites.can_edit, invites.can_land, invites.expires, invites.daily_from, invites.daily_to FROM invites JOIN users ON owner=users.id WHERE token=? AND enabled=1 AND starts<=? AND expires>? AND (recipient IS NULL OR recipient=?)', invite, now, now, me.id).first();
    const minute = (Math.floor(now / 60000) + 540) % 1440;
    const active = row && (row.daily_from <= row.daily_to
      ? minute >= row.daily_from && minute < row.daily_to
      : minute >= row.daily_from || minute < row.daily_to);
    if(active){
      if(method==='GET'&&url.searchParams.has('permission'))return json({canLand:!!row.can_land,canEdit:!!row.can_edit});
      if(preview&&!JSON.parse(row.dome).transparent){
        return json({...publicDome(row),invitation:invite,canLand:!!row.can_land,canEdit:!!row.can_edit,deferred:true,transparent:false});
      }
      const d=decodeDome(row.dome);
      if(method==='PUT'){
        if(!row.can_edit)return error('この招待には建築の編集権限がありません。',403);
        const {objects:items,buildVersion}=unpackUpload(await read(request,quota+1024));
        if(buildVersion!==(d.buildVersion??0))return error('他の人が建築を変更しました。最新の配置を読み直します。',409);
        const shared=new Set((d.objects??[]).map(o=>o.type));
        if(!validObjects(items,d.drive??[])||items.some(o=>Object.keys(o).some(k=>!['type','x','y','z','angle','fence','alwaysOn','lockId','text'].includes(k))||
          o.type.startsWith('tool:')&&!shared.has(o.type)||
          (o.type!=='locked-door'&&o.lockId!==undefined)))return error('無効な配置です。');
        d.objects=items;d.buildVersion=buildVersion+1;
        const data=encodeDome(d);
        if(encoder.encode(data).length+avatarSize(row.avatar_config)>quota)return error('ドームの保存容量を超えています。',413);
        const saved=await saveRevision(db,row,data,'guest',now,' AND EXISTS (SELECT 1 FROM invites WHERE token=? AND owner=? AND enabled=1 AND can_edit=1 AND starts<=? AND expires>? AND daily_from=? AND daily_to=? AND (recipient IS NULL OR recipient=?))',[invite,row.id,now,now,row.daily_from,row.daily_to,me.id]);
        if(!saved.meta.changes)return error('保存前に権限または配置が変更されました。',409);
        return json({buildVersion:d.buildVersion});
      }

      // Invitees only need the geometry used by placed tools, never the owner's files.
      const placed=new Set(d.objects?.map(o=>o.type));
      const visible=(d.drive??[]).filter(f=>f.toolId&&placed.has('tool:'+f.toolId));
      const asset=url.searchParams.get('asset');
      if(asset){
        if(!visible.some(f=>f.remote===asset))return error('参照できません。',403);
        return json({text:await getAsset(d,asset,true,env)});
      }
      d.sharedTools=visible.map(f=>({
        toolId:f.toolId,scale:f.scale,
        ...(f.remote?{remote:f.remote}:{text:geometry(f.text)})
      }));
      delete d.drive;
      row.dome=JSON.stringify(d);
    }
    return active ? json({ ...publicDome(row), canEdit:!!row.can_edit,canLand: !!row.can_land, invitation: invite })
      : error('招待は無効か、利用時間外です。', 404);
  }
  const appearance = /^\/api\/appearance\/([a-f0-9-]{36})(?:\/([0-4])\/(front|back))?$/.exec(path);
  if (method === 'GET' && appearance) {
    const [, version, index, side] = appearance;
    const row = await query('SELECT id,avatar_config FROM users WHERE avatar_version=?', version).first();
    if (!row?.avatar_config) return error('アバターが見つかりません。', 404);
    const avatar = JSON.parse(row.avatar_config);
    if (!side) return json(clientAvatar(avatar, version));
    const reference = avatar.expressions[Number(index)]?.[side];
    if (/^d1:[a-f0-9-]{36}$/.test(reference || '')) {
      const image = await query('SELECT png FROM avatar_images WHERE id=? AND owner=?', reference.slice(3), row.id).first();
      if (image) return new Response(Uint8Array.from(atob(image.png), value => value.charCodeAt(0)), {
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' }
      });
    }
    const source = imageUrl(reference);
    if (!source) return error('アバター画像が見つかりません。', 404);
    let upstream, target = source;
    try {
      for (let hop = 0; hop < 3; hop++) {
        upstream = await fetch(target, { redirect: 'manual', headers: { Accept: 'image/png' } });
        if (![301,302,303,307,308].includes(upstream.status)) break;
        const location = upstream.headers.get('Location');
        target = location && imageUrl(new URL(location, target).href);
        if (!target) break;
      }
      if (!upstream?.ok) return error('ImgBB の画像を取得できませんでした' +
        (upstream ? '（HTTP ' + upstream.status + '）。' : '。'), 502);
      const bytes = new Uint8Array(await upstream.arrayBuffer());
      const png = [137,80,78,71,13,10,26,10];
      const format = png.every((value,i) => bytes[i] === value) ? 'image/png' :
        String.fromCharCode(...bytes.slice(0,4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8,12)) === 'WEBP'
          ? 'image/webp' : null;
      if (bytes.length > 800000 || !format) return error('ImgBB の画像形式またはサイズを確認してください。', 502);
      return new Response(bytes, { headers: {
        'Content-Type': format, 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff'
      } });
    } catch {
      return error('ImgBB から画像を読み込めませんでした。', 502);
    }
  }
  if (!me) return error('ログインしてください。', 401);
  if (/^\/api\/(messages|dm|notifications|reports)(?:\/|$)/.test(path)) {
    const response = await inboxApi(request,url,db,me,now,read);
    if (response) return response;
  }
  if(method==='POST'&&path==='/api/facility'){
    const {room,password,rack,pass,page=0}=await read(request,2048);
    const personal=room==='personal';
    if(!personal&&!['control','data'].includes(room))return error('部屋が不正です。');
    const secret=personal?me.password_hash:(env.ROOM_PASSWORD||env.ADMIN_VIEW_PASSWORD);
    if(!secret)return error('Worker に ROOM_PASSWORD を設定してください。',503);
    const signature=async expires=>{
      const key=await crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
      return hex(await crypto.subtle.sign('HMAC',key,encoder.encode(JSON.stringify([room,token,expires]))));
    };
    if(!pass){
      const client=personal?'personal-room:'+me.id:'facility:'+await digest(request.headers.get('CF-Connecting-IP')||me.id);
      const window=Math.floor(now/300000);
      const attempts=await query('INSERT INTO auth_limits VALUES(?,?,1) ON CONFLICT(client) DO UPDATE SET hits=CASE WHEN window=excluded.window THEN hits+1 ELSE 1 END, window=excluded.window RETURNING hits',client,window).first();
      if(attempts.hits>10)return error('試行回数が多いため5分後に再試行してください。',429);
      if(typeof password!=='string'||!(personal?equal(await passwordHash(password,me.salt),me.password_hash):equal(await digest(password),await digest(secret))))return error('パスワードが違います。',403);
      const expires=now+600000;
      return json({expires,proof:await signature(expires)});
    }
    if((!personal&&room!=='data')||!Number.isSafeInteger(pass.expires)||pass.expires<=now||typeof pass.proof!=='string'||!equal(pass.proof,await signature(pass.expires)))return error('入室認証が必要です。',403);
    const sql=[
      "SELECT count(*) AS 登録ドーム数, coalesce(sum(json_extract(dome,'$.transparent')=1),0) AS 透明ドーム数, coalesce(sum(coalesce(json_extract(dome,'$.lights'),1)),0) AS 照明有効 FROM users",
      "SELECT coalesce(sum(CASE WHEN o.type='array' THEN abs(json_extract(o.value,'$[1]')) ELSE 1 END),0) AS 配置総数, count(distinct coalesce(json_extract(o.value,'$.type'),json_extract(o.value,'$[2].type'))) AS 道具の種類, coalesce(sum(json_extract(o.value,'$.type') LIKE 'tool:%'),0) AS OBJ配置数 FROM users u,json_each(u.dome,'$.objects') o",
      "SELECT count(*) AS ファイル数, coalesce(sum(json_extract(f.value,'$.kind')='obj'),0) AS OBJ数, coalesce(sum(json_extract(f.value,'$.remote') IS NOT NULL),0) AS 外部保存数 FROM users u,json_each(u.dome,'$.drive') f WHERE json_extract(f.value,'$.kind')!='dir'",
      "SELECT count(*) AS 招待総数, coalesce(sum(enabled=1 AND starts<=? AND expires>?),0) AS 有効期間内, coalesce(sum(expires<=?),0) AS 期限切れ FROM invites"
    ];
    if(!Number.isInteger(rack)||rack<0||rack>7||!Number.isSafeInteger(page)||page<0||page>1000000)return error('サーバーまたはページが無効です。');
    const stats=!personal&&rack<4?await query(sql[rack],...(rack===3?[now,now,now]:[])).first():{};
    const offset=page*12;
    const dome=decodeDome(me.dome);
    let rows;
    if(rack===2){
      rows=(dome.drive||[]).slice(page,page+2).map(({remote,provider,...file})=>file);
      if(rows[0]&&dome.drive[page].remote)rows[0].text=await getAsset(dome,dome.drive[page].remote,false,env);
      return json({time:now,stats,rows:rows.slice(0,1),more:rows.length>1});
    }
    if(rack===1)rows=(dome.objects||[]).slice(offset,offset+13);
    else{
      const sources=[
        ["SELECT slot,name,json_extract(dome,'$.title') AS title,json_extract(dome,'$.accent') AS accent,json_extract(dome,'$.lights') AS lights,json_extract(dome,'$.transparent') AS transparent,coalesce(json_extract(dome,'$.placementCount'),json_array_length(dome,'$.objects')) AS objects FROM users ORDER BY slot"],
        null,null,
        ['SELECT owner,recipient,starts,expires,daily_from,daily_to,enabled,can_land FROM invites WHERE owner=? OR recipient=? ORDER BY expires DESC,rowid',me.id,me.id],
        ['SELECT actor_name,kind,origin,destination,lane,created_at FROM travel_history WHERE actor=? ORDER BY created_at DESC,id',me.id],
        ['SELECT mode,author,peer_name,outgoing,body,created_at FROM message_history WHERE owner=? ORDER BY seq DESC',me.id],
        ['SELECT kind,subject,created_at,seen FROM notifications WHERE owner=? ORDER BY seq DESC',me.id],
        ["SELECT name,slot,avatar_version,json_remove(dome,'$.vault','$.drive','$.objects','$.placementCount') AS settings FROM users WHERE id=?",me.id]
      ];
      if(personal)sources[0]=[sources[0][0].replace(' ORDER BY slot',' WHERE id=?'),me.id];
      const [statement,...args]=sources[rack];
      rows=(await query(statement+' LIMIT 13 OFFSET ?',...args,offset).all()).results;
      if(rack===7&&rows[0])rows[0].settings=JSON.parse(rows[0].settings);
    }
    return json({time:now,stats,rows:rows.slice(0,12),more:rows.length>12});
  }
  if(method==='POST'&&path==='/api/airlog'){
    const {room='commons',op,plan}=await read(request,8192);
    if(!/^[a-zA-Z0-9_-]{1,48}$/.test(room)||!['track','detach','resume','finish'].includes(op))return error('運航記録が不正です。');
    if(op==='track'||op==='detach'){
      if(!plan||!['solo','shuttle'].includes(plan.kind)||!['central','ground','public-1','public--1',me.id].includes(plan.dock)||
        ![0,1,2].includes(plan.lane)||!Number.isFinite(plan.seconds)||plan.seconds<4||plan.seconds>7200||
        !Array.isArray(plan.points)||plan.points.length<2||plan.points.length>10||
        !plan.points.every(p=>Array.isArray(p)&&p.length===3&&p.every(n=>Number.isFinite(n)&&Math.abs(n)<1e6)))return error('帰投経路が不正です。');
    }
    return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch('https://internal/airlog',{method:'POST',body:JSON.stringify({owner:me.id,op,plan})});
  }
  if(method==='POST'&&path==='/api/shuttle'){
    const {room='commons',op,id,dock,pose,route,duration}=await read(request,4096);
    if(!/^[a-zA-Z0-9_-]{1,48}$/.test(room)||!['call','board','leave','takeoff','move','abort','approach','land','return','status'].includes(op))return error('運航指示が無効です。');
    if(['move','abort'].includes(op)&&(!Array.isArray(pose)||pose.length!==6||!pose.every(v=>Number.isFinite(v)&&Math.abs(v)<1e6)))return error('位置が無効です。');
    if(op==='approach'&&!['central','ground','public-1','public--1'].includes(dock)&&!uuid.test(dock))return error('着陸先が無効です。');
    if(op==='approach'&&route!==undefined&&(!Array.isArray(route)||route.length<3||route.length>8||!route.every(p=>Array.isArray(p)&&p.length===3&&p.every(n=>Number.isFinite(n)&&Math.abs(n)<1e6))))return error('進入経路が無効です。');
    const params=new URLSearchParams({owner:me.id,op,id,dock,duration,route:JSON.stringify(route??null),pose:JSON.stringify(pose??null)});
    return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch('https://internal/shuttle?'+params,{method:'POST'});
  }

  if (method === 'GET' && path === '/api/domes') {
    const after = Number(url.searchParams.get('after') || 0);
    if (!Number.isSafeInteger(after) || after < 0) return error('カーソルが無効です。');
    const directory = query("SELECT id,name,slot,CASE WHEN json_extract(dome,'$.transparent')=1 THEN json_remove(dome,'$.drive','$.vault','$.toolOrder','$.shortcuts') ELSE json_remove(dome,'$.drive','$.vault','$.toolOrder','$.shortcuts','$.objects','$.placementCount','$.floorImage') END AS dome FROM users WHERE slot>? ORDER BY slot LIMIT 81", after);
    const sync = !after && url.searchParams.has("sync");
    const shared = sync && url.searchParams.has('cache');
    const cached = shared && directoryCache.get(db);
    const hit = cached && cached.until > now;
    const incoming = !after && url.searchParams.has('incoming');
    const queries = hit ? [] : [directory];
    if(sync) queries.push(query(messagesSql,me.id),query(notificationsSql,me.id));
    if(incoming){
      await ensureInvites(db);
      const minute=(Math.floor(now/60000)+540)%1440;
      queries.push(
        query('SELECT owner,token,can_land FROM invites WHERE recipient=? AND enabled=1 AND starts<=? AND expires>? AND ((daily_from<=daily_to AND ?>=daily_from AND ?<daily_to) OR (daily_from>daily_to AND (?>=daily_from OR ?<daily_to))) ORDER BY rowid DESC',me.id,now,now,minute,minute,minute,minute),
        query('SELECT invites.token,users.name FROM invites JOIN users ON users.id=invites.owner WHERE recipient=? AND delivered=0 AND enabled=1 AND starts<=? AND expires>? ORDER BY starts DESC LIMIT 30',me.id,now,now)
      );
    }
    const rows=queries.length===1 ? [await directory.all()] : await db.batch(queries);
    let page=hit ? cached.page : undefined;
    if(!page){
      const {results}=rows.shift();
      const domes=results.slice(0, 80).map(row => {
        const { objects, ...dome } = publicDome(row);
        return dome.transparent ? { ...dome, visibleObjects: objects } : dome;
      });
      const next=results.length>80 ? results[79].slot : null;
      page={domes,next};
      if(shared && next===null){
        const text=JSON.stringify(domes);
        page.hash=await digest(text);
        if(text.length<=1000000)directoryCache.set(db,{page,until:now+12000});
      }
    }
    const history=sync && rows.shift(), notices=sync && rows.shift();
    const known=page.hash && url.searchParams.getAll('have').includes(page.hash);
    return json({
      blockRuns:1,...page,domes:known?undefined:page.domes,
      messages:history?.results?.reverse(),notifications:notices?.results,
      activeInvites:rows[0]?.results,pendingInvites:rows[1]?.results
    });
  }
  if (path === '/api/account/delete' && method === 'POST') {
    const { password } = await read(request, 2048);
    if (typeof password !== 'string' || !equal(await passwordHash(password, me.salt), me.password_hash)) {
      return error('パスワードが違います。', 401);
    }
    const recipientColumn = await query("SELECT name FROM pragma_table_info('invites') WHERE name='recipient'").first();
    const cleanupInvites = recipientColumn
      ? query('DELETE FROM invites WHERE owner=? OR recipient=?', me.id, me.id)
      : query('DELETE FROM invites WHERE owner=?', me.id);
    await db.batch([
      cleanupInvites,
      query('DELETE FROM sessions WHERE uid=?', me.id),
      query('DELETE FROM users WHERE id=?', me.id)
    ]);
    await removeAssets(env,JSON.parse(me.dome).vault??[]);
    return json({});
  }
  if (path === '/api/logout' && method === 'POST') {
    await query('DELETE FROM sessions WHERE token=?', token).run();
    return json({});
  }
  // Older profiles stored image URLs without byte counts. Measure once on the next save.
  if(method==='PUT' && (path==='/api/dome'||path==='/api/avatar') && me.avatar_config){
    const config=JSON.parse(me.avatar_config);
    const sizes=config.imageBytes??={};
    const missing=[...new Set(config.expressions.flatMap(f=>[f.front,f.back]))].filter(ref=>!sizes[ref]);
    if(missing.length){
      try{
        await Promise.all(missing.map(async ref=>{
          if(/^d1:[a-f0-9-]{36}$/.test(ref)){
            const row=await query('SELECT png FROM avatar_images WHERE id=? AND owner=?',ref.slice(3),me.id).first();
            sizes[ref]=atob(row.png).length;
          }else{
            let url=imageUrl(ref);
            for(let i=0;url&&i<3;i++){
              const response=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(8000)});
              if(response.ok){sizes[ref]=(await response.arrayBuffer()).byteLength;break}
              const next=response.headers.get('Location');
              url=next&&imageUrl(new URL(next,url).href);
            }
          }
          if(!sizes[ref])throw Error('image size');
        }));
        me.avatar_config=JSON.stringify(config);
        await query('UPDATE users SET avatar_config=? WHERE id=? AND avatar_version IS ?',me.avatar_config,me.id,me.avatar_version).run();
      }catch{
        if(path==='/api/dome')return error('既存画像の容量を取得できません。再試行してください。',503);
      }
    }
  }
  if(path==='/api/build-history'){
    const dome=decodeDome(me.dome),current=dome.buildVersion??0;
    if(method==='GET'){
      const cursor=Number(url.searchParams.get('before')||Number.MAX_SAFE_INTEGER);
      if(!Number.isSafeInteger(cursor)||cursor<1)return error('履歴の指定が無効です。');
      return json({current,...await listRevisions(db,me.id,now,cursor)});
    }
    if(method==='POST'){
      let {target,version,action}=await read(request,1024);
      if(action!==undefined&&!['undo','redo'].includes(action))return error('操作が無効です。');
      if(version!==current)return error('新しい変更を読み込んでから、もう一度操作してください。',409);
      if(action){
        target=await historyStep(db,me.id,current,action,now);
        if(!target)return error(action==='undo'?'取り消せる変更はありません。':'復元できる変更はありません。',400);
      }
      if(!Number.isSafeInteger(target)||target<1||target>current)return error('履歴を選択してください。');
      const items=await restoreItems(db,me.id,dome,target,now);
      if(!items)return error('履歴が期限切れか、途中の差分がありません。',410);
      if(!validObjects(items,dome.drive??[]))return error('必要な道具が見つからないため復元できません。',409);
      const data=encodeDome({...dome,objects:items,buildVersion:current+1});
      if(encoder.encode(data).length+avatarSize(me.avatar_config)>quota)return error('復元すると保存容量を超えます。',413);
      const saved=await saveRevision(db,me,data,action??'restore',now);
      if(!saved.meta.changes)return error('保存内容が変わりました。もう一度操作してください。',409);
      return json({objects:items,buildVersion:current+1});
    }
  }
  if (path === '/api/dome' && method === 'PUT') {
    const old=decodeDome(me.dome);
    const { buildVersion=0,floorColor=old.floorColor??'#eaf4ff',floorImage=old.floorImage??'',drive=old.drive??[],driveVersion=0,toolOrder:requestedOrder=old.toolOrder??null,shortcuts:requestedKeys=old.shortcuts??{},transparent, lights = true, gravity = 21, objects: items, title = '', accent = 'violet' } = unpackUpload(await read(request, 14*quota));
    if(buildVersion!==(old.buildVersion??0))return error('他の人が建築を変更しました。最新の配置を読み直します。',409);
    if(typeof floorColor!=='string'||!/^#[a-f0-9]{6}$/i.test(floorColor)||typeof floorImage!=='string'||(floorImage&&!imageUrl(floorImage)))return error('床の設定が無効です。');
    if (!Number.isFinite(gravity) || gravity < 2 || gravity > 60 || typeof lights !== 'boolean' || typeof transparent !== 'boolean' || !validObjects(items,Array.isArray(drive)?drive.filter(Boolean):[]) || typeof title !== 'string' ||
        Array.from(title.trim()).length > 30 || !['violet', 'cyan', 'pink', 'mint', 'amber'].includes(accent)) return error('ドームの設定が無効です。');

    if(!validDrive(drive))return error('フォルダまたはOBJの設定が無効です。');
    if(driveVersion!==(old.driveVersion??0))return error('別画面の更新があります。再読み込みしてください。',409);
    let toolOrder=requestedOrder;
    if(Array.isArray(toolOrder)){
      if(toolOrder.length>49||toolOrder.some(k=>typeof k!=='string'))return error('道具の並びが無効です。');
      const before=new Set(old.drive?.filter(f=>f.toolId).map(f=>'tool:'+f.toolId));
      const current=new Set(drive.filter(f=>f.toolId).map(f=>'tool:'+f.toolId));
      toolOrder=toolOrder.filter(k=>railTools.has(k)||objects.has(k)||current.has(k));
      for(const key of current)if(!before.has(key)&&!toolOrder.includes(key))toolOrder.push(key);
      if(!toolOrder.length)toolOrder=['block'];
    }
    if(toolOrder!==null&&(!Array.isArray(toolOrder)||!toolOrder.length||toolOrder.length>49||new Set(toolOrder).size!==toolOrder.length||
      toolOrder.some(k=>typeof k!=='string'||(!railTools.has(k)&&!objects.has(k)&&!(k.startsWith('tool:')&&uuid.test(k.slice(5)))))))return error('道具の並びが無効です。');
    if(!requestedKeys||typeof requestedKeys!=='object'||Array.isArray(requestedKeys))return error('キー設定が無効です。');
    const shortcuts={};
    for(const [k,type] of Object.entries(requestedKeys)){
      if(!/^[1-9]$/.test(k)||typeof type!=='string')return error('キー設定が無効です。');
      if((railTools.has(type)||objects.has(type)||drive.some(f=>f.toolId&&'tool:'+f.toolId===type))&&(!toolOrder||toolOrder.includes(type)))shortcuts[k]=type;
    }
    const created=[];
    let committed=false;
    try{
      const vault=await storeAssets(env,old,drive,created);
      const changed=JSON.stringify(shortcuts)!==JSON.stringify(old.shortcuts??{})||JSON.stringify(drive)!==JSON.stringify(old.drive??[])||JSON.stringify(toolOrder)!==JSON.stringify(old.toolOrder??null);
      const avatarBytes=avatarSize(me.avatar_config);
      const data=encodeDome({railLayout:true,buildVersion:buildVersion+Number(JSON.stringify(items)!==JSON.stringify(old.objects??[])),floorColor,floorImage,transparent,lights,gravity,objects:items,title:title.trim(),accent,drive,toolOrder,shortcuts,vault,driveVersion:driveVersion+Number(changed)});
      if(encoder.encode(data).length+avatarBytes>quota)return error(env.UPLOADTHING_TOKEN?'保存容量 1 MiB を超えます。':'保存容量 1 MiB を超えます。大型ファイルには UPLOADTHING_TOKEN が必要です。',413);
      const saved=await saveRevision(db,me,data,'owner',now);
      const row=saved.meta.changes?{...me,dome:data}:null;


      if(!row)return error('保存内容が別画面で更新されました。再読み込みしてください。',409);
      committed=true;
      await removeAssets(env,(old.vault??[]).filter(a=>!vault.some(v=>v.id===a.id)));
      return json({...publicDome(row),avatarBytes});
    }catch(e){
      if(e.storageStatus)return error(e.message,e.storageStatus);
      if(String(e.message).includes('D1_ERROR'))throw e;
      return error('UploadThing の保存に失敗しました。トークンと接続を確認してください。',502);
    }finally{if(!committed)await removeAssets(env,created)}
  }
  if (method==='POST' && path==='/api/history') {
    const {id,kind,from=null,to=null,lane=null}=await read(request,2048);
    const place=value=>value===null || ['ground','central','public--1','public-1'].includes(value) ||
      (typeof value==='string' && uuid.test(value));
    if (typeof id!=='string' || !uuid.test(id) || !['takeoff','landing','dome'].includes(kind) ||
        !place(from) || !place(to) ||
        (kind==='takeoff' && (!from || to!==null)) ||
        (kind==='landing' && (from!==null || !to)) ||
        (kind==='dome' && (!from || !to || from===to || lane!==null)) ||
        (kind!=='dome' && ![1,2].includes(lane))) return error('移動履歴の内容を確認してください。');
    const names=new Map([['ground','地上空港'],['central','中央広場'],['public--1','ルーメン庭園'],['public-1','プリズム展望台']]);
    for (const target of new Set([from,to].filter(Boolean))) {
      if (names.has(target)) continue;
      const row=await query('SELECT name,dome FROM users WHERE id=?',target).first();
      if (!row) return error('移動先のドームが見つかりません。',404);
      names.set(target,JSON.parse(row.dome).title || row.name+' のドーム');
    }
    const result=await query('INSERT INTO travel_history VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING',
      id,me.id,me.name,kind,names.get(from) ?? null,names.get(to) ?? null,lane,now).run();
    return json({stored:!!result.meta.changes});
  }
  if (method==='POST' && path==='/api/report') {
    const {target,note}=await read(request,4096);
    if (typeof target!=='string' || !uuid.test(target) || target===me.id || typeof note!=='string' || !note.trim() || note.length>400) return error('通報内容を確認してください。');
    const id = crypto.randomUUID();
    const result=await query('INSERT INTO moderation_reports (id,reporter,target,note,created_at) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM users WHERE id=?)',
      id,me.id,target,note.trim(),now,target).run();
    return result.meta.changes?json({id}):error('ユーザーが見つかりません。',404);
  }
  if(me&&path==='/api/invitations'&&method==='PUT'){
    const {token}=await read(request,1024);
    if(!uuid.test(token??''))return error('招待が無効です。');
    await query('UPDATE invites SET delivered=1 WHERE recipient=? AND token=?',me.id,token).run();
    return json({});
  }
  if (path === '/api/invitations' && method === 'GET') {
    const rows = await query('SELECT invites.token,users.name FROM invites JOIN users ON users.id=invites.owner WHERE recipient=? AND enabled=1 AND starts<=? AND expires>? ORDER BY starts DESC LIMIT 30', me.id,now,now).all();
    return json({ invites: rows.results });
  }
  if (path === '/api/invite' && method === 'GET') {
    const data = await query('SELECT token,recipient,starts,expires,enabled,can_land,can_edit,daily_from,daily_to,count(*) OVER() AS total FROM invites WHERE owner=? ORDER BY rowid DESC', me.id).all();
    return json({ invites: data.results,total:data.results[0]?.total??0 });
  }
  if (path === '/api/invite' && ['POST','PUT'].includes(method)) {
    const settings = await read(request, 4096);
    const { starts = now, expires = 253402300799000, enabled = true, canLand = true, canEdit=false, dailyFrom = 0, dailyTo = 1440, recipient = null } = settings;
    if (!Number.isSafeInteger(starts) || !Number.isSafeInteger(expires) || starts >= expires ||
        expires !== 253402300799000 && expires > now + 366 * day || typeof enabled !== 'boolean' || typeof canLand !== 'boolean' || typeof canEdit!=='boolean' ||
        !Number.isInteger(dailyFrom) || dailyFrom < 0 || dailyFrom >= 1440 ||
        !Number.isInteger(dailyTo) || dailyTo < 0 || dailyTo > 1440 || dailyFrom === dailyTo) {
      return error('招待の日時と権限を確認してください。');
    }
    const prior=method==='POST'&&recipient&&uuid.test(recipient)?await query('SELECT token FROM invites WHERE owner=? AND recipient=? ORDER BY rowid DESC LIMIT 1',me.id,recipient).first():null;
    const id = prior?.token??(method === 'POST' ? crypto.randomUUID() : settings.token);
    if (method === 'PUT'||prior) {
      if (!uuid.test(id || '')) return error('招待が見つかりません。', 404);
      const changed = await query('UPDATE invites SET starts=?,expires=?,enabled=?,can_land=?,can_edit=?,daily_from=?,daily_to=? WHERE token=? AND owner=?',
        starts, expires, +enabled, +canLand, +canEdit, dailyFrom, dailyTo, id, me.id).run();
      if (!changed.meta.changes) return error('招待が見つかりません。', 404);
      const target=await query('SELECT recipient FROM invites WHERE token=? AND owner=?',id,me.id).first();
      if(target?.recipient)await query('UPDATE invites SET enabled=0 WHERE owner=? AND recipient=? AND token<>?',me.id,target.recipient,id).run();
    } else {
      if (recipient !== null && (recipient === me.id || !uuid.test(recipient) ||
        !await query('SELECT id FROM users WHERE id=?',recipient).first())) return error('招待するユーザーを選んでください。');
      const invitation = query('INSERT INTO invites(token,owner,expires,starts,enabled,can_land,can_edit,daily_from,daily_to,recipient) VALUES (?,?,?,?,?,?,?,?,?,?)',
        id, me.id, expires, starts, +enabled, +canLand, +canEdit, dailyFrom, dailyTo,recipient);
      // Direct invitations are also delivered by /invitations. The inbox is optional.
      await invitation.run();
      if (recipient && enabled) {
        try {
          await notification(query,recipient,id,'invite',me.name,id,now).run();
        } catch (cause) {
          console.warn('Invite saved, inbox notification failed',cause.message);
          return json({ invite:id, notified:false });
        }
      }
    }
    return json({ invite: id,updated:!!prior });
  }
  if (path === '/api/avatar' && method === 'DELETE') {
    await query('UPDATE users SET avatar_version=NULL, avatar_config=NULL WHERE id=?', me.id).run();
    return json({ starter: 'pilot-' + me.slot });
  }
  if (path === '/api/avatar' && method === 'PUT') {
    const avatar = await read(request);
    if (!validAvatarSettings(avatar)) return error('アバターの設定を確認してください。');
    const previous=JSON.parse(me.avatar_config||"null");
    const refs=new Set(avatar.expressions.flatMap(f=>[f.front,f.back]));
    let uploadBytes=0;
    const reused=new Set();
    for(const ref of refs){
      if(ref.startsWith("data:image/png;base64,")){
        try{uploadBytes+=atob(ref.slice(22)).length}catch{return error('PNGの内容を確認してください。')}
      }else if(!ref.startsWith('/api/appearance/'+me.avatar_version+'/'))return error('画像の参照が無効です。');
      else {const [,index,side]=ref.split("/").slice(-3);reused.add(previous?.expressions[index]?.[side])}
    }
    for(const ref of reused){const n=previous?.imageBytes?.[ref];if(!n)return error("既存画像の容量を確認できません。",503);uploadBytes+=n}
    if(uploadBytes+encoder.encode(me.dome).length>quota)return error("保存容量 1 MiB を超えます。",413);
    let saved;
    try {
      saved = await storeImages(avatar, me.avatar_config ? JSON.parse(me.avatar_config) : null,
        me.avatar_version, env.IMGBB_API_KEY);
    } catch (failure) {
      if (failure.message === 'IMGBB_NOT_CONFIGURED') return error('ImgBB のキーが実行中の Worker に設定されていません。', 503, failure.message);
      if (failure.message === 'IMGBB_TIMEOUT') return error('ImgBB の応答が制限時間内に届きませんでした。', 504, failure.message);
      if (failure.message === 'IMGBB_REDIRECT') return error('ImgBB が別の接続先への転送を返しました。', 502, failure.message);
      if (failure.message === 'IMGBB_UNREACHABLE') return error('Worker から ImgBB に接続できませんでした。時間をおいて再試行してください。', 502, failure.message);
      const status = /^IMGBB_HTTP_(\d{3})$/.exec(failure.message)?.[1];
      if (status) {
        const detail = status === '401' || status === '403' ? 'ImgBB がアップロードを拒否しました。' :
          status === '429' ? 'ImgBB のアップロード回数の上限に達しました。' :
          status.startsWith('2') ? 'ImgBB は成功を返しましたが、画像のURLを取得できませんでした。' :
          'ImgBB が画像を受け付けませんでした。';
        return error(detail + '（HTTP ' + status + '）', 502, 'IMGBB_UPLOAD_FAILED');
      }
      throw failure;
    }
    if (!saved) return error('正面と背面に、背景が透過されたPNGを使ってください。');
    const version = crypto.randomUUID();
    const bytes=avatarSize(JSON.stringify(saved));
    if(bytes+encoder.encode(me.dome).length>quota)return error('保存容量 1 MiB を超えます。',413);
    const result = await query('UPDATE users SET avatar_version=?, avatar_config=? WHERE id=? AND avatar_version IS ? AND length(CAST(dome AS BLOB))<=?',
      version, JSON.stringify(saved), me.id, me.avatar_version, quota-bytes).run();
    if (!result.meta.changes) return error('別の画面でアバターが更新されました。', 409);
    return json({ avatar: version,avatarBytes:bytes });
  }
  return error('ページが見つかりません。', 404);
}
