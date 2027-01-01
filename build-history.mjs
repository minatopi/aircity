import {decodeDome} from './block-storage.mjs';
﻿// A revision stores only the old values and indexes needed to undo one save.
// A run [start,count] copies unchanged objects from the newer revision.
const ready=new WeakSet();
const windowMs=86400000;
export async function ensureHistory(db){
  if(ready.has(db))return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS build_history(owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,version INTEGER NOT NULL,stamp INTEGER NOT NULL,kind TEXT NOT NULL,previous_count INTEGER NOT NULL,current_count INTEGER NOT NULL,patch TEXT NOT NULL,PRIMARY KEY(owner,version))').bind(),
    db.prepare('CREATE INDEX IF NOT EXISTS build_expiry ON build_history(stamp)').bind()
  ]);
  ready.add(db);
}
export async function purgeHistory(db,now=Date.now()){
  await ensureHistory(db);
  await db.prepare('DELETE FROM build_history WHERE stamp<=?').bind(now-windowMs).run();
}
export function reversePatch(before,after){
  const positions=new Map(after.map((o,i)=>[JSON.stringify(o),i]));
  const patch=[];
  for(const o of before){
    const index=positions.get(JSON.stringify(o)),last=patch.at(-1);
    if(index===undefined)patch.push(o);
    else if(Array.isArray(last)&&last[0]+last[1]===index)last[1]++;
    else patch.push([index,1]);
  }
  return patch;
}
export function undoPatch(items,patch){
  const result=[];
  for(const part of patch){
    if(!Array.isArray(part)){result.push(part);continue}
    const [start,count]=part;
    for(let i=start;i<start+count;i++)result.push(items[i]);
  }
  return result;
}
export async function saveRevision(db,row,data,kind,now,guard='',args=[]){
  const old=decodeDome(row.dome),next=decodeDome(data);
  const where=' WHERE id=? AND dome=? AND avatar_version IS ?'+guard;
  const params=[row.id,row.dome,row.avatar_version,...args];
  const update=db.prepare('UPDATE users SET dome=?'+where).bind(data,...params);
  if(next.buildVersion===(old.buildVersion??0))return update.run();
  await ensureHistory(db);
  const before=old.objects??[],after=next.objects;
  const patch=JSON.stringify(reversePatch(before,after));
  // D1 executes both statements atomically under the same permission and revision guard.
  const record=db.prepare('INSERT INTO build_history(owner,version,stamp,kind,previous_count,current_count,patch) SELECT id,?,?,?,?,?,? FROM users'+where)
    .bind(next.buildVersion,now,kind,before.length,after.length,patch,...params);
  const [,saved]=await db.batch([record,update]);
  return saved;
}
export async function listRevisions(db,owner,now,cursor){
  await ensureHistory(db);
  const {results}=await db.prepare('SELECT version,stamp,kind,previous_count,current_count FROM build_history WHERE owner=? AND stamp>? AND version<? ORDER BY version DESC LIMIT 51')
    .bind(owner,now-windowMs,cursor).all();
  return {entries:results.slice(0,50),next:results.length>50?results[49].version:null};
}
export async function restoreItems(db,owner,dome,target,now){
  await ensureHistory(db);
  let version=dome.buildVersion,items=dome.objects??[];
  while(version>=target){
    const {results}=await db.prepare('SELECT version,patch FROM build_history WHERE owner=? AND stamp>? AND version BETWEEN ? AND ? ORDER BY version DESC LIMIT 10')
      .bind(owner,now-windowMs,target,version).all();
    if(!results.length)return null;
    for(const change of results){
      if(change.version!==version)return null;
      items=undoPatch(items,JSON.parse(change.patch));version--;
    }
  }
  return items;
}

export async function historyStep(db,owner,current,action,now){
  await ensureHistory(db);
  const {results}=await db.prepare('SELECT version,kind FROM build_history WHERE owner=? AND stamp>? AND version<=? ORDER BY version')
    .bind(owner,now-windowMs,current).all();
  const undo=[],redo=[];
  let previous;
  for(const {version,kind} of results){
    if(version!==previous+1){undo.length=0;redo.length=0}
    previous=version;
    if(kind==='undo'){undo.pop();redo.push(version)}
    else if(kind==='redo'){redo.pop();undo.push(version)}
    else{undo.push(version);redo.length=0}
  }
  return previous===current?(action==='undo'?undo:redo).at(-1):undefined;
}
