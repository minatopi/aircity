import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readdirSync,readFileSync} from 'node:fs';
import {Room} from './worker.mjs';
import {accountApi} from './accounts.mjs';

test('two-lane shuttle dispatch, permissions, boarding, pilot control and hangar',async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const mem=new Map();
  const room=new Room({storage:{
    setAlarm:async()=>{},transaction:fn=>fn({
      list:async({prefix})=>new Map([...mem].filter(([k])=>k.startsWith(prefix))),
      get:async k=>structuredClone(mem.get(k)),delete:async k=>mem.delete(k),
      put:async(k,v)=>mem.set(k,structuredClone(v))
    })
  }},{});
  const db=new DatabaseSync(':memory:');
  const migrations=new URL('./migrations/',import.meta.url);
  for(const file of readdirSync(migrations).sort())db.exec(readFileSync(new URL(file,migrations),'utf8'));
  const env={DB:{
    prepare:sql=>({bind:(...args)=>({
      first:async()=>db.prepare(sql).get(...args),
      run:async()=>sql.startsWith('SELECT')?{results:db.prepare(sql).all(...args)}:{meta:db.prepare(sql).run(...args)}
    })}),batch:async list=>Promise.all(list.map(q=>q.run()))
  },ROOMS:{idFromName:n=>n,get:()=>({fetch:(url,init)=>room.fetch(new Request(url,init))})}};
  const request=(path,method,body,token)=>accountApi(new Request('https://local/api/'+path,{method,headers:token?{Authorization:'Bearer '+token}:{},body:JSON.stringify(body)}),env);
  const user=async name=>(await request('register','POST',{name,password:'hello123'})).json();
  const a=await user('pilot'),b=await user('friend');
  const call=(op,id,token=a.token)=>request('shuttle','POST',{op,dock:'central',pose:[1,2,3,0,0,0],id},token);
  mem.set('peer:test',{seen:now,runway:a.dome.id+':1'});
  assert.equal((await call('call')).status,409);
  mem.clear();
  const first=await (await call('call')).json();
  assert.equal(first.shuttle.owner,a.dome.id);
  assert.equal(first.runways.length,2);
  const id=first.shuttle.id;
  assert.equal((await call('call')).status,409);
  assert.equal((await call('return',id)).status,409);
  now+=41000;
  await room.alarm();
  assert.equal((await call('return',id,b.token)).status,403);
  const c=await user('third'),d=await user('fourth'),e=await user('fifth');
  for(const token of [b.token,c.token,d.token])assert.equal((await call('board',id,token)).status,200);
  assert.equal((await call('board',id,e.token)).status,409);
  assert.equal((await call('board',id)).status,200);
  assert.equal((await call('takeoff',id,b.token)).status,403);
  assert.equal((await call('takeoff',id)).status,200);
  now+=11000;
  assert.equal((await call('move',id,b.token)).status,403);
  assert.equal((await call('move',id)).status,200);
  assert.equal((await call('approach',id)).status,200);
  now+=6000;
  assert.equal((await (await call('land',id)).json()).shuttle.seats.length,0);
  now+=37000;
  assert.equal((await (await call('status')).json()).shuttle,null);
  db.close();
});
