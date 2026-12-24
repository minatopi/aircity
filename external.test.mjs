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
