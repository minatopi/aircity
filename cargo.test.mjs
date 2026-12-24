import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readdirSync,readFileSync} from 'node:fs';
import {Room} from './worker.mjs';
import {accountApi} from './accounts.mjs';

test('two-lane cargo dispatch, permissions, stock, recall and hangar',async t=>{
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
  const call=(op,id,token=a.token)=>request('cargo','POST',{op,item:'crane',id},token);
  mem.set('peer:test',{seen:now,runway:a.dome.id+':1'});
  assert.equal((await call('call')).status,409);
  mem.clear();
  const first=await (await call('call')).json();
  assert.equal(first.cargo.owner,a.dome.id);
  assert.equal(first.runways.length,2);
  const id=first.cargo.id;
  assert.equal((await call('call')).status,409);
  assert.equal((await call('return',id)).status,409);
  now+=41000;
  await room.alarm();
  assert.equal((await call('return',id,b.token)).status,403);
  assert.equal((await (await call('receive',id)).json()).supplies.crane,1);
  assert.equal((await (await call('receive',id)).json()).supplies.crane,1);
  const item={type:'crane',x:4,z:2,angle:0};
  const put=objects=>request('dome','PUT',{objects,transparent:true,lights:true,shortcuts:{7:'crane'}},a.token);
  assert.equal((await put([item,{...item,x:-4}])).status,400);
  const saved=await (await put([item])).json();
  assert.equal(saved.supplies.crane,1);
  assert.equal(saved.shortcuts[7],'crane');
  const returned=await (await call('return',id)).json();
  assert.equal(returned.cargo.returnAt,now);
  assert.equal(returned.supplies.crane,1);
  now+=37000;
  assert.equal((await (await call('status')).json()).cargo,null);
  db.close();
});
