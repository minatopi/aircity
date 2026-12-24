import { UTApi } from 'uploadthing/server';

const encoder=new TextEncoder();
const mib=1024*1024;
const encode=bytes=>btoa(String.fromCharCode(...bytes));
const decode=str=>Uint8Array.from(atob(str),c=>c.charCodeAt(0));
const client=env=>new UTApi({token:env.UPLOADTHING_TOKEN});
const storageError=(message,status=400)=>Object.assign(new Error(message),{storageStatus:status});

export async function removeAssets(env,assets){
  if(!assets.length)return;
  try{
    const result=await client(env).deleteFiles(assets.map(a=>a.key));
    if(!result.success)console.warn('UploadThing cleanup incomplete');
  }catch{console.warn('UploadThing cleanup failed')}
}

export async function getAsset(dome,id,geometryOnly=false){
  const info=dome.vault?.find(a=>a.id===id);
  if(!info)return null;
  const res=await fetch(info.url,{redirect:'error',signal:AbortSignal.timeout(20000)});
  if(!res.ok)throw storageError('UploadThing から読み込めません。',502);
  const key=await crypto.subtle.importKey('raw',decode(info.secret),'AES-GCM',false,['decrypt']);
  const content=await crypto.subtle.decrypt({name:'AES-GCM',iv:decode(info.iv)},key,await res.arrayBuffer());
  const text=new TextDecoder().decode(content);
  return geometryOnly?geometry(text):text;
}
export function geometry(text){
  return text.split(/\r?\n/).filter(l=>/^\s*[vf]\s/.test(l)).map(l=>l.split('#')[0]).join('\n');
}

// A reference can only be reused from this account's previous committed snapshot.
export async function storeAssets(env,old,files,created,upload=async file=>client(env).uploadFiles(file)){
  const vault=new Map();
  let total=0;
  for(const file of files){
    if(file.kind==='dir')continue;
    if(file.remote&&file.text===undefined){
      const known=old.vault?.find(a=>a.id===file.remote&&a.kind===file.kind);
      if(!known)throw storageError('保存元のファイルが見つかりません。');
      if(!vault.has(known.id))total+=known.bytes;
      vault.set(known.id,known);
      file.bytes=known.bytes;
      continue;
    }
    delete file.remote;
    delete file.bytes;
    const bytes=encoder.encode(file.text);
    const size=file.kind==='binary'?Math.floor(bytes.length*3/4)-Number(file.text.endsWith('='))-Number(file.text.endsWith('==')):bytes.length;
    if(size<256*1024||!env.UPLOADTHING_TOKEN)continue;
    if(size>8*mib)throw storageError('1ファイルは8 MiBまでです。',413);
    total+=size;
    if(total>64*mib)throw storageError('大型ファイルの合計は64 MiBまでです。',413);
    const secret=crypto.getRandomValues(new Uint8Array(32)),iv=crypto.getRandomValues(new Uint8Array(12));
    const key=await crypto.subtle.importKey('raw',secret,'AES-GCM',false,['encrypt']);
    const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,bytes);
    const id=crypto.randomUUID();
    const {data}=await upload(new File([encrypted],id+'.bin',{type:'application/octet-stream'}));
    if(!data?.key||!data.ufsUrl)throw storageError('UploadThing への保存に失敗しました。',502);
    const asset={id,key:data.key,url:data.ufsUrl,secret:encode(secret),iv:encode(iv),bytes:size,kind:file.kind};
    created.push(asset);
    vault.set(id,asset);
    delete file.text;
    file.remote=id;
    file.bytes=size;
  }
  if(total>64*mib)throw storageError('大型ファイルの合計は64 MiBまでです。',413);
  return [...vault.values()];
}
