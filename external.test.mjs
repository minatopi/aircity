import test from 'node:test';
import assert from 'node:assert/strict';
import {storeAssets,getAsset} from './external.mjs';

test('large files are encrypted, reused by owner, and verified on read',async t=>{
  const env={UPLOADTHING_TOKEN:'test-only'};
  const text='v 0 0 0\nf 1 2 3\n#'+'private'.repeat(40000);
  const files=[{kind:'obj',text},{kind:'text',text:'local'}];
  let encrypted;
  const vault=await storeAssets(env,{},files,[],async file=>{
    encrypted=new Uint8Array(await file.arrayBuffer());
    return {data:{key:'test-key',ufsUrl:'https://example.invalid/asset'}};
  });
  assert.equal(vault.length,1);
  assert(!new TextDecoder().decode(encrypted).includes('private'));
  assert.equal(files[0].text,undefined);
  assert.equal(files[1].text,'local');
  assert.equal(files[0].remote,vault[0].id);
  const reused=await storeAssets(env,{vault},[files[0],{...files[0]}],[],()=>assert.fail('duplicate upload'));
  assert.deepEqual(reused,vault);
  await assert.rejects(storeAssets(env,{},[files[0]],[]));
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url,'https://example.invalid/asset');
    return new Response(encrypted);
  });
  assert.equal(await getAsset({vault},files[0].remote),text);
  assert.equal(await getAsset({vault},files[0].remote,true),'v 0 0 0\nf 1 2 3');
  encrypted[0]^=1;
  await assert.rejects(getAsset({vault},files[0].remote));
});
test('small files stay local and oversize uploads are rejected',async()=>{
  const files=[{kind:'text',text:'test'}];
  assert.deepEqual(await storeAssets({}, {},files,[]),[]);
  await assert.rejects(storeAssets({UPLOADTHING_TOKEN:'test-only'},{},[{kind:'text',text:'a'.repeat(8388609)}],[]),e=>e.storageStatus===413);
});
test('UploadThing uses a 1024-byte boundary, measured before base64',async()=>{
  const files=[{kind:'text',text:'a'.repeat(1023)},{kind:'text',text:'あ'.repeat(341)+'a'},
    {kind:'binary',text:btoa('z'.repeat(1023))},{kind:'binary',text:btoa('z'.repeat(1024))}];
  const vault=await storeAssets({UPLOADTHING_TOKEN:'test'}, {},files,[],async()=>({data:{key:'mock',ufsUrl:'https://example.invalid/file'}}));
  assert.equal(vault.length,2);
  assert.deepEqual(files.map(f=>f.provider),[undefined,'uploadthing',undefined,'uploadthing']);
});
test('ImgBB takes precedence for small and large images and restores binary data',async t=>{
  const images=new Map();
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    if(opts.method==='POST'){
      assert.equal(new URL(url).hostname,'api.imgbb.com');
      const target='https://i.ibb.co/test/'+images.size+'.png';
      images.set(target,opts.body.get('image'));
      return Response.json({success:true,data:{image:{url:target}}});
    }
    return new Response(Buffer.from(images.get(url),'base64'));
  });
  const files=[8,2048].map(n=>({path:'/pic'+n+'.png',kind:'binary',text:btoa('12345678'+'z'.repeat(n))}));
  const originals=files.map(f=>f.text);
  const env={IMGBB_API_KEY:'test',UPLOADTHING_TOKEN:'test'};
  const vault=await storeAssets(env,{},files,[],()=>assert.fail('image went to UploadThing'));
  assert.equal(vault.length,2);
  for(const [i,f] of files.entries()){
    assert.equal(f.provider,'imgbb');
    assert.equal(await getAsset({vault},f.remote),originals[i]);
  }
  assert.deepEqual(await storeAssets(env,{vault},files,[]),vault);
  assert.equal(images.size,2);
});

test('private UploadThing content can be reopened after a direct link expires',async t=>{
  const env={UPLOADTHING_TOKEN:Buffer.from(JSON.stringify({apiKey:'sk_testonly',appId:'fixture',regions:['sea1']})).toString('base64')};
  const text='data'.repeat(500),files=[{kind:'text',text}];
  let data;
  const vault=await storeAssets(env,{},files,[],async file=>{
    data=await file.arrayBuffer();
    return {data:{key:'test-key',ufsUrl:'https://example.invalid/expired'}};
  });
  let requests=0;
  t.mock.method(globalThis,'fetch',async url=>{
    requests++;
    if(requests===1)return new Response(null,{status:403});
    const link=new URL(url);
    assert(link.pathname.endsWith('/test-key'));
    assert(link.searchParams.has('signature'));
    return new Response(data);
  });
  assert.equal(await getAsset({vault},files[0].remote,false,env),text);
  assert.equal(requests,2);
});
