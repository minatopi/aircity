import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readdirSync,readFileSync} from 'node:fs';
import {Room} from './worker.mjs';
import {accountApi,validObjects} from './accounts.mjs';

async function fixture(t){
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
      all:async()=>({results:db.prepare(sql).all(...args)}),
      run:async()=>sql.startsWith('SELECT')?{results:db.prepare(sql).all(...args)}:{meta:db.prepare(sql).run(...args)}
    })}),batch:async list=>Promise.all(list.map(q=>q.run()))
  },ROOMS:{idFromName:n=>n,get:()=>({fetch:(url,init)=>room.fetch(new Request(url,init))})}};
  const request=(path,method,body,token)=>accountApi(new Request('https://local/api/'+path,{method,headers:token?{Authorization:'Bearer '+token}:{},body:JSON.stringify(body)}),env);
  const user=async name=>(await request('register','POST',{name,password:'hello123'})).json();
  const a=await user('pilot'),b=await user('friend');
  return {mem,room,db,env,request,user,a,b,advance:ms=>now+=ms,clock:()=>now};
}

test('two-lane shuttle dispatch, permissions, boarding, pilot control and hangar',async t=>{
  const {mem,room,db,request,user,a,b,advance,clock}=await fixture(t);
  const call=(op,id,token=a.token)=>request('shuttle','POST',{op,dock:'central',route:op==='approach'?[[140,20,120],[80,5,120],[40,1,120]]:undefined,pose:[1,2,3,0,0,0],id},token);
  mem.set('peer:test',{seen:clock(),runway:a.dome.id+':1'});
  assert.equal((await call('call')).status,409);
  mem.clear();
  const first=await (await call('call')).json();
  assert.equal(first.shuttle.owner,a.dome.id);
  assert.equal(first.runways.length,2);
  const id=first.shuttle.id;
  assert.equal((await call('call')).status,409);
  assert.equal((await call('return',id)).status,409);
  advance(41000);
  await room.alarm();
  assert.equal((await call('return',id,b.token)).status,403);
  const c=await user('third'),d=await user('fourth'),e=await user('fifth');
  for(const token of [b.token,c.token,d.token])assert.equal((await call('board',id,token)).status,200);
  assert.equal((await call('board',id,e.token)).status,409);
  assert.equal((await call('board',id)).status,200);
  assert.equal((await call('takeoff',id,b.token)).status,403);
  assert.equal((await call('takeoff',id)).status,200);
  advance(11000);
  assert.equal((await call('move',id,b.token)).status,403);
  assert.equal((await call('move',id)).status,200);
  assert.equal((await call('approach',id)).status,200);
  const received=await (await call('status',id,b.token)).json();
  assert.equal(received.shuttle.route.length,3);
  assert.equal(received.shuttle.approach,clock());
  assert.equal((await call('abort',id,b.token)).status,403);
  const cancelled=await (await call('abort',id)).json();
  assert.equal(cancelled.shuttle.target,undefined);
  assert.equal((await call('approach',id)).status,200);
  advance(6000);
  assert.equal((await (await call('land',id)).json()).shuttle.seats.length,0);
  advance(37000);
  assert.equal((await (await call('status')).json()).shuttle,null);
  db.close();
});

test('facility passwords, session isolation, rack summaries and expiry',async t=>{
  const {db,env,request,user,a,b,advance}=await fixture(t);

  const access=(body,token=a.token)=>request('facility','POST',{room:'data',...body},token);
  assert.equal((await access({password:'wrong'})).status,503);
  env.ROOM_PASSWORD='test-facility-only';
  assert.equal((await access({password:'wrong'})).status,403);
  const control=await (await access({room:'control',password:env.ROOM_PASSWORD})).json();
  assert.equal((await access({pass:control,rack:0})).status,403);
  const pass=await (await access({password:env.ROOM_PASSWORD})).json();
  assert.equal((await access({pass,rack:0},b.token)).status,403);
  assert.equal((await access({pass,rack:8})).status,400);
  for(let rack=0;rack<8;rack++){
    const result=await (await access({pass,rack})).json();
    assert.equal(Object.keys(result.stats).length,rack<4?3:0);
    assert(Array.isArray(result.rows));
    assert(Object.values(result.stats).every(Number.isFinite));
  }
  const files=[{path:'/first.txt',kind:'text',text:'line one\nline two'},{path:'/second.txt',kind:'text',text:'second'}];
  db.prepare('UPDATE users SET dome=? WHERE id=?').run(JSON.stringify({drive:files,objects:[]}),a.dome.id);
  assert.equal((await (await access({pass,rack:2})).json()).rows[0].text,files[0].text);
  assert.equal((await (await access({pass,rack:2,page:1})).json()).rows[0].text,'second');
  const otherPass=await (await access({password:env.ROOM_PASSWORD},b.token)).json();
  assert.deepEqual((await (await access({pass:otherPass,rack:2},b.token)).json()).rows,[]);
  advance(600001);
  assert.equal((await access({pass,rack:0})).status,403);
  db.close();
});

test('personal database uses the login password, binds access to one session and filters the directory',async t=>{
  const {db,request,a,b,advance}=await fixture(t);
  const access=(body,token=a.token)=>request('facility','POST',{room:'personal',...body},token);
  assert.equal((await access({password:'incorrect'})).status,403);
  const pass=await (await access({password:'hello123'})).json();
  assert.ok(pass.proof);
  assert.equal((await access({pass,rack:0},b.token)).status,403);
  const directory=await (await access({pass,rack:0})).json();
  assert.deepEqual(directory.rows.map(row=>row.name),['pilot']);
  assert.deepEqual(directory.stats,{});
  for(let rack=1;rack<8;rack++){
    const response=await access({pass,rack});
    assert.equal(response.status,200);
    assert(!/password_hash|hello123/.test(await response.text()));
  }
  advance(600001);
  assert.equal((await access({pass,rack:1})).status,403);
  db.close();
});
test('lost pilots return to an airport, rejoin in flight or finish while the room sleeps',async t=>{
  const {db,request,a,b,advance,clock}=await fixture(t);
  const plan={kind:'solo',dock:'ground',points:[[200,-1100,70],[100,-1180,70],[10,-1199,70]],seconds:12,lane:0};
  const log=(op,token=a.token)=>request('airlog','POST',{op,plan},token);
  const first=await (await log('track')).json();
  assert.equal(first.start,clock()+3500);
  assert.equal((await (await log('resume',b.token)).json()).plan,null);
  advance(5500);
  const resume=await (await log('resume')).json();
  assert.equal(resume.plan.dock,'ground');
  assert.ok(resume.plan.end>clock());
  assert.equal((await (await log('resume')).json()).plan,null);
  await log('detach');advance(17000);
  const landed=await (await log('resume')).json();
  assert.ok(landed.plan.end<clock());
  const command=(op,id)=>request('shuttle','POST',{op,id,pose:[100,60,0,0,0,0]},a.token);
  plan.id=(await (await command('call')).json()).shuttle.id;
  advance(35000);await command('board',plan.id);await command('takeoff',plan.id);advance(11000);
  plan.kind='shuttle';plan.lane=2;
  await log('track');advance(4500);
  const recovered=await (await log('resume')).json();
  assert.equal(recovered.shuttle.auto,true);
  assert.equal(recovered.shuttle.target,'ground');
  assert.equal((await command('abort',plan.id)).status,200);
  await log('detach');advance(16000);
  const done=await (await command('status')).json();
  assert.ok(done.shuttle.returnAt<=clock());
  assert.deepEqual(done.shuttle.seats,[]);
  advance(37000);
  assert.equal((await (await command('status')).json()).shuttle,null);
  db.close();
});

test('basement objects stay inside the furnishing area and clear the stairs',()=>{
  const place=(x,y,z)=>validObjects([{type:'block',x,y,z,angle:0}]);
  assert(place(-10,-4,16));
  assert(place(3,-2,21));
  assert(!place(9,-4,20));
  assert(!place(0,-5,14));
  assert(!place(0,-1,14));
  assert(!place(0,-3,9));
  assert(place(0,0,0));
});

test('unlimited invitations survive a day and explicit expiry is respected',async t=>{
  const {request,a,b,advance,clock}=await fixture(t);
  const create=async settings=>(await request('invite','POST',settings,a.token)).json();
  const open=async entry=>(await request('visit?invite='+entry.invite,'GET',undefined,b.token)).status;
  const forever=await create({}),short=await create({expires:clock()+3600000});
  assert.equal(await open(short),200);
  advance(25*3600000);
  assert.equal(await open(forever),200);
  assert.notEqual(await open(short),200);
});

test('dome saves and reads more than 240 placements',async t=>{
  const {request,a}=await fixture(t);
  const objects=Array.from({length:500},(_,i)=>({type:'block',angle:0,x:i%25-12,z:Math.floor(i/25)-10,y:0}));
  const saved=await request('dome','PUT',{...a.dome,transparent:false,objects},a.token);
  assert.equal(saved.status,200);
  assert.equal((await (await request('me','GET',undefined,a.token)).json()).dome.objects.length,500);
});

test('asset endpoint follows storage redirects and restores the authenticated file',async t=>{
  const {request,a,db}=await fixture(t);
  const {storeAssets}=await import('./external.mjs');
  const text='abc'.repeat(800),drive=[{path:'/note.txt',kind:'text',text}];
  let bytes;
  const vault=await storeAssets({UPLOADTHING_TOKEN:'mock'}, {},drive,[],async f=>{
    bytes=await f.arrayBuffer();
    return {data:{key:'stored',ufsUrl:'https://example.invalid/file'}};
  });
  db.prepare('UPDATE users SET dome=? WHERE id=?').run(JSON.stringify({drive,vault}),a.dome.id);
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.equal(opts.redirect,'follow');
    return new Response(bytes);
  });
  const result=await request('asset?id='+drive[0].remote,'GET',undefined,a.token);
  assert.equal(result.status,200);
  assert.equal((await result.json()).text,text);
});

test('door secrets stay on server, floor and fences round-trip with the standard floor unchanged',async t=>{
  const {a,b,request}=await fixture(t);
  const password='separate-door-code';
  const created=await request('build-door','POST',{op:'create',password},a.token);
  assert.equal(created.status,200);
  const {lockId}=await created.json();
  const open=code=>request('build-door','POST',{op:'open',id:lockId,password:code},b.token);
  assert.equal((await open('wrong')).status,403);
  assert.equal((await open(password)).status,200);
  const objects=['door','locked-door','block'].map((type,x)=>({type,x,y:0,z:0,angle:0,...(x===1?{lockId}:x===2?{fence:2}:{})}));
  const save=settings=>request('dome','PUT',{...a.dome,transparent:false,objects,...settings},a.token);
  const plain=await (await save({})).json();
  assert.equal(plain.floorColor,'#eaf4ff');assert.equal(plain.floorImage,'');
  assert.deepEqual(plain.objects,objects);assert(!JSON.stringify(plain).includes(password));
  const custom=await (await save({buildVersion:plain.buildVersion,floorImage:'https://i.ibb.co/test/floor.jpg',floorColor:'#123456'})).json();
  assert.equal(custom.floorColor,'#123456');assert.equal(custom.floorImage,'https://i.ibb.co/test/floor.jpg');
});

test('invitation delivery persists and building rights require explicit permission on every save',async t=>{
  const {request,a,b,user}=await fixture(t);
  const {invite}=await (await request('invite','POST',{recipient:b.dome.id},a.token)).json();
  const next=async()=> (await (await request('domes?after=0&incoming=1','GET',undefined,b.token)).json()).pendingInvites;
  assert.equal((await next())[0].token,invite);
  await request('invitations','PUT',{token:invite},b.token);
  assert.equal((await next()).length,0);
  const url='visit?invite='+invite;
  const view=async()=> (await (await request(url,'GET',undefined,b.token)).json());
  const objects=[{type:'stairs',x:1,y:0,z:0,angle:0,fence:2}];
  const edit=(buildVersion,token=b.token)=>request(url,'PUT',{objects,buildVersion,drive:[],title:'unauthorized'},token);
  assert.equal((await view()).canEdit,false);
  assert.equal((await edit(0)).status,403);
  const set=canEdit=>request('invite','PUT',{token:invite,canEdit},a.token);
  assert.equal((await set(true)).status,200);
  assert.equal((await view()).canEdit,true);
  assert.equal((await edit(0,(await user('other')).token)).status,404);
  assert.equal((await edit(0)).status,200);
  assert.equal((await edit(0)).status,409);
  const owner=(await (await request('me','GET',undefined,a.token)).json()).dome;
  assert.deepEqual(owner.objects,objects);assert.notEqual(owner.title,'unauthorized');
  assert.equal((await request('dome','PUT',{...a.dome,objects:[],transparent:false},a.token)).status,409);
  await set(false);
  assert.equal((await edit(1)).status,403);
});

test('rail modes allow both sides, right only and corners on stairs and blocks',()=>{
  for(const type of ['stairs','glass','block']){
    for(const fence of [0,1,2,3,4])assert.equal(validObjects([{type,fence,x:0,y:0,z:0,angle:0}]),fence!==4);
  }
});

test('rail tools keep old fence values, rotations and stacked items intact',async t=>{
  const {a,request}=await fixture(t);
  const toolOrder=['block','rail-both','rail-right','rail-corner'];
  const shortcuts={5:'rail-corner'};
  const objects=[1,2,3].flatMap((fence,x)=>[
    {type:['block','glass','stairs'][x],x,y:0,z:0,angle:Math.PI/2,fence},
    {type:'lamp',x,y:1,z:0,angle:0}
  ]);
  const result=await request('dome','PUT',{...a.dome,objects,transparent:false,toolOrder,shortcuts},a.token);
  assert.equal(result.status,200);
  const {dome}=await (await request('me','GET',undefined,a.token)).json();
  assert.deepEqual(dome.objects,objects);
  assert.deepEqual(dome.toolOrder,toolOrder);
  assert.deepEqual(dome.shortcuts,shortcuts);
  assert(!validObjects([{type:'rail-both',x:0,z:0,angle:0}]));
});

test('reissuing a direct invitation keeps one token and refreshes rights after relogin',async t=>{
  const {a,b,request,db,advance}=await fixture(t);
  const send=async opts=>(await request('invite','POST',{recipient:b.dome.id,...opts},a.token)).json();
  const first=await send({enabled:false});
  const second=await send({canEdit:true});
  assert.equal(second.invite,first.invite);assert.equal(second.updated,true);
  assert.equal(db.prepare('SELECT count(*) n FROM invites WHERE owner=? AND recipient=?').get(a.dome.id,b.dome.id).n,1);
  advance(3*86400000);
  const login=await (await request('login','POST',{name:'friend',password:'hello123'})).json();
  const list=await (await request('domes?incoming=1&sync=1','GET',undefined,login.token)).json();
  for(const key of ['messages','notifications']){
    const single=await (await request(key,'GET',undefined,login.token)).json();
    assert.deepEqual(list[key],single[key]);
  }
  assert.equal(list.activeInvites[0].token,first.invite);
  const data=await (await request('visit?invite='+first.invite,'GET',undefined,login.token)).json();
  assert.equal(data.canEdit,true);
});
test('all previous placements remain valid and new blocks fit the dome perimeter',()=>{
  const at=(x,y,z)=>validObjects([{type:'block',x,y,z,angle:0,fence:1}]);
  assert(at(25,15,0));assert(at(33,0,0));assert(at(23,0,23));
  assert(!at(34,0,0));assert(!at(33,15,0));
});

test('24h inverse deltas restore guest and owner placements, including undo of restore',async t=>{
  const {a,b,request,advance,db,env}=await fixture(t);
  const {purgeHistory}=await import('./build-history.mjs');
  const history=async token=>(await request('build-history','GET',undefined,token)).json();
  const restore=(target,version)=>request('build-history','POST',{target,version},a.token);
  const base=Array.from({length:100},(_,i)=>({type:'block',angle:0,x:i%10,z:Math.floor(i/10),y:0}));
  const saved=await request('dome','PUT',{...a.dome,transparent:false,objects:base},a.token);
  assert.equal(saved.status,200);
  const {invite}=await (await request('invite','POST',{recipient:b.dome.id,canEdit:true},a.token)).json();
  const changed=base.slice();changed[7]={...changed[7],fence:3};changed.splice(22,1);
  const guest=await request('visit?invite='+invite,'PUT',{objects:changed,buildVersion:1},b.token);
  assert.equal(guest.status,200);
  const patch=db.prepare('SELECT patch FROM build_history WHERE owner=? AND version=2').get(a.dome.id).patch;
  assert(patch.length<300);
  assert.deepEqual((await history(a.token)).entries.map(e=>e.kind),['guest','owner']);
  assert.equal((await history(b.token)).entries.length,0);
  assert.equal((await restore(2,1)).status,409);
  assert.deepEqual((await (await restore(2,2)).json()).objects,base);
  assert.deepEqual((await (await restore(3,3)).json()).objects,changed);
  assert.deepEqual((await (await restore(1,4)).json()).objects,[]);
  assert.equal((await history(a.token)).entries[0].kind,'restore');
  advance(86400000);
  assert.equal((await history(a.token)).entries.length,0);
  assert.equal((await restore(5,5)).status,410);
  await purgeHistory(env.DB);
  assert.equal(db.prepare('SELECT count(*) n FROM build_history').get().n,0);
});

test('undo and redo step through saves and a new edit discards the redo branch',async t=>{
  const {a,request,advance}=await fixture(t);
  let version=0;
  async function save(x){
    const res=await request('dome','PUT',{...a.dome,transparent:false,buildVersion:version,objects:[{type:'block',x,z:0,angle:0}]},a.token);
    assert.equal(res.status,200);version=(await res.json()).buildVersion;
  }
  async function step(action,x){
    const res=await request('build-history','POST',{action,version},a.token);
    if(x===null){assert.equal(res.status,400);return}
    assert.equal(res.status,200);const data=await res.json();version=data.buildVersion;
    assert.equal(data.objects[0]?.x,x);
  }
  await save(1);await save(2);await save(3);
  await step('undo',2);await step('undo',1);await step('redo',2);await step('redo',3);
  await step('redo',null);await step('undo',2);await save(4);await step('redo',null);
  await step('undo',2);await step('undo',1);await step('undo',undefined);await step('undo',null);
  advance(86400000);await step('redo',null);
});

test('RTC delivers batched ICE candidates in order and clears the inbox',async t=>{
  const {room}=await fixture(t);
  const call=async(action,id,body)=>(await room.fetch(new Request('https://local/rtc/'+action,{
    method:body?'POST':'GET',headers:{Authorization:'Bearer '+id},body:JSON.stringify(body)
  }))).json();
  const {id:from}=await call('join',null,{});
  const {id:to}=await call('join',null,{});
  const candidates=['first','second','third'].map(candidate=>({candidate}));
  await call('signal',from,{to,candidate:candidates[0],extraCandidates:candidates.slice(1)});
  assert.deepEqual((await call('poll',to)).messages,candidates.map(candidate=>({from,candidate})));
  assert.deepEqual((await call('poll',to)).messages,[]);
});

test('conditional directory sync shares only public data and expires',async t=>{
  const {a,b,request,advance,db}=await fixture(t);
  const sync=async(user,hash='')=>(await request('domes?sync=1&incoming=1&cache=1&have='+hash,'GET',undefined,user.token)).json();
  const first=await sync(a);
  assert.match(first.hash,/^[a-f0-9]{64}$/);
  assert.ok(first.domes.length);
  await request('messages','POST',{id:crypto.randomUUID(),mode:'group',body:'private history',outgoing:true},a.token);
  const mine=await sync(a,first.hash);
  assert.equal(mine.messages[0].body,'private history');
  const other=await sync(b,first.hash);
  assert.equal(other.domes,undefined);
  assert.deepEqual(other.messages,[]);
  assert.deepEqual(other.notifications,[]);
  db.prepare("UPDATE users SET dome=json_set(dome,'$.title','new title') WHERE name='pilot'").run();
  advance(13000);
  const changed=await sync(b,first.hash);
  assert.notEqual(changed.hash,first.hash);
  assert.ok(changed.domes.some(d=>d.title==='new title'));
});

test('block runs preserve ordered placement, count, permissions and lazy previews',async t=>{
  const {a,b,request,db}=await fixture(t);
  const {packBlocks,encodeDome,decodeDome}=await import('./block-storage.mjs');
  const objects=[];
  for(const axis of ['x','y','z'])for(const sign of [1,-1]){
    for(let i=0;i<10;i++)objects.push({type:axis==='y'?'glass':'block',angle:0,x:0,y:0,z:0,fence:sign===1?1:2,[axis]:sign===1?i:9-i});
  }
  const runs=packBlocks(objects);
  assert.equal(runs.length,6);
  assert.deepEqual(decodeDome(encodeDome({objects})),{objects});
  assert.deepEqual(decodeDome(JSON.stringify({objects})),{objects});
  const save=await request('dome','PUT',{transparent:false,runs},a.token);
  assert.equal(save.status,200);
  assert.deepEqual((await save.json()).objects,objects);
  const stored=JSON.parse(db.prepare('SELECT dome FROM users WHERE id=?').get(a.dome.id).dome);
  assert.equal(stored.placementCount,60);
  assert.deepEqual(stored.objects,runs);
  const {invite}=await (await request('invite','POST',{recipient:b.dome.id,canEdit:true},a.token)).json();
  const visit='visit?invite='+invite;
  const preview=await (await request(visit+'&preview=1','GET',undefined,b.token)).json();
  assert.equal(preview.deferred,true);
  for(const key of ['drive','objects','floorImage','sharedTools','vault'])assert(!Object.hasOwn(preview,key));
  assert.deepEqual((await (await request(visit,'GET',undefined,b.token)).json()).objects,objects);
  const bad=await request(visit,'PUT',{buildVersion:1,runs:[['x',100000000,objects[0]]]},b.token);
  assert.equal(bad.status,400);
  const changed=await request('dome','PUT',{transparent:true,buildVersion:1,runs},a.token);
  assert.equal(changed.status,200);
  const visible=await (await request(visit+'&preview=1','GET',undefined,b.token)).json();
  assert.deepEqual(visible.objects,objects);
  const directory=await (await request('domes','GET',undefined,b.token)).json();
  assert.deepEqual(directory.domes.find(d=>d.id===a.dome.id).visibleObjects,objects);
});

test('editable sign text survives owner and guest saves with validation',async t=>{
  const {a,b,request}=await fixture(t);
  const sign={type:'sign',x:3,z:0,y:0,angle:0,text:'北住宅駅 →'};
  const response=await request('dome','PUT',{...a.dome,transparent:false,objects:[sign],toolOrder:['block','sign']},a.token);
  assert.equal(response.status,200);
  const saved=await response.json();
  assert.deepEqual(saved.objects,[sign]);
  assert(saved.toolOrder.includes('sign'));
  const {invite}=await (await request('invite','POST',{recipient:b.dome.id},a.token)).json();
  await request('invite','PUT',{token:invite,canEdit:true},a.token);
  const edit=text=>request('visit?invite='+invite,'PUT',{objects:[{...sign,text}],buildVersion:saved.buildVersion},b.token);
  for(const text of [' ',null,5,'x'.repeat(41),'a\nb'])assert.equal((await edit(text)).status,400);
  assert.equal((await edit('受付はこちら')).status,200);
  const owner=(await (await request('me','GET',undefined,a.token)).json()).dome;
  assert.equal(owner.objects[0].text,'受付はこちら');
});
