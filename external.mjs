import { UTApi } from 'uploadthing/server';

import { uploadDriveImage } from './imgbb.mjs';

function isImage(file){
  if(file.kind!=='binary')return false;
  const header=atob(file.text.slice(0,32));
  return header.startsWith('\x89PNG\r\n\x1a\n')||header.startsWith('\xff\xd8\xff')||
    /^GIF8[79]a/.test(header)||/^RIFF....WEBP/s.test(header)||header.startsWith('BM')||
    /^....ftyp(avif|avis|heic|heix|mif1)/s.test(header)||/\.(png|jpe?g|gif|webp|bmp|avif|heic|tiff?|ico)$/i.test(file.path??'');
}
function toBase64(buffer){
  const bytes=new Uint8Array(buffer);
  let binary='';
  for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(binary);
}
const encoder=new TextEncoder();
const mib=1024*1024;
const encode=bytes=>btoa(String.fromCharCode(...bytes));
const decode=str=>Uint8Array.from(atob(str),c=>c.charCodeAt(0));
const client=env=>new UTApi({token:env.UPLOADTHING_TOKEN});
const storageError=(message,status=400)=>Object.assign(new Error(message),{storageStatus:status});

export async function removeAssets(env,assets){
  assets=assets.filter(a=>a.key&&a.provider!=='imgbb');
  if(!assets.length)return;
  try{
    const result=await client(env).deleteFiles(assets.map(a=>a.key));
    if(!result.success)console.warn('UploadThing cleanup incomplete');
  }catch{console.warn('UploadThing cleanup failed')}
}

export async function getAsset(dome,id,geometryOnly=false,env){
  const info=dome.vault?.find(a=>a.id===id);
  if(!info)return null;
  const image=info.provider==='imgbb';
  if(image&&geometryOnly)return null;
  async function download(url){
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
    try{
      const res=await fetch(url,{redirect:'follow',signal:controller.signal});
      if(!res.ok)throw storageError((image?'ImgBB':'UploadThing')+' の取得エラー HTTP '+res.status,502);
      const data=await res.arrayBuffer();
      if(image)return toBase64(data);
      const key=await crypto.subtle.importKey('raw',decode(info.secret),'AES-GCM',false,['decrypt']);
      const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:decode(info.iv)},key,data);
      const text=new TextDecoder().decode(plain);
      return geometryOnly?geometry(text):text;
    }finally{clearTimeout(timer)}
  }
  try{return await download(info.url)}
  catch(first){
    if(!image&&info.key&&env?.UPLOADTHING_TOKEN){
      try{
        const {ufsUrl}=await client(env).generateSignedURL(info.key);
        return await download(ufsUrl);
      }catch(error){
        if(error.storageStatus)throw error;
        if(error.name==='OperationError')throw storageError('保存内容を検証できません。元ファイルを再アップロードしてください。',422);
      }
    }
    if(first.storageStatus)throw first;
    throw storageError((image?'ImgBB':'UploadThing')+' から取得できません。ファイル一覧で再度開いてください。',502);
  }
}
export function geometry(text){
  return text.split(/\r?\n/).filter(l=>/^\s*[vf]\s/.test(l)).map(l=>l.split('#')[0]).join('\n');
}

// A reference can only be reused from this account's previous committed snapshot.
export async function storeAssets(env,old,files,created,upload=async file=>client(env).uploadFiles(file)){
  const vault=new Map();
  let total=0;
  for(const file of files){
    delete file.provider;
    if(file.kind==='dir')continue;
    if(file.remote&&file.text===undefined){
      const known=old.vault?.find(a=>a.id===file.remote&&a.kind===file.kind);
      if(!known)throw storageError('保存元のファイルが見つかりません。');
      if(!vault.has(known.id))total+=known.bytes;
      vault.set(known.id,known);
      file.bytes=known.bytes;
      file.provider=known.provider??'uploadthing';
      continue;
    }
    delete file.remote;
    delete file.bytes;
    const bytes=encoder.encode(file.text);
    const size=file.kind==='binary'?Math.floor(bytes.length*3/4)-Number(file.text.endsWith('='))-Number(file.text.endsWith('==')):bytes.length;
    const image=isImage(file);
    if(!image&&(size<1024||!env.UPLOADTHING_TOKEN))continue;
    if(image&&!env.IMGBB_API_KEY?.trim())throw storageError('画像保存には IMGBB_API_KEY が必要です。',503);
    if(size>8*mib)throw storageError('1ファイルは8 MiBまでです。',413);
    total+=size;
    if(total>64*mib)throw storageError('大型ファイルの合計は64 MiBまでです。',413);
    if(image){
      let url;
      try{url=await uploadDriveImage(env.IMGBB_API_KEY.trim(),file.text)}
      catch{throw storageError('ImgBB に画像を保存できません。画像形式とキーを確認してください。',502)}
      const id=crypto.randomUUID();
      vault.set(id,{id,provider:'imgbb',url,bytes:size,kind:file.kind});
      delete file.text;
      Object.assign(file,{remote:id,bytes:size,provider:'imgbb'});
      continue;
    }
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
    file.provider='uploadthing';
    file.bytes=size;
  }
  if(total>64*mib)throw storageError('大型ファイルの合計は64 MiBまでです。',413);
  return [...vault.values()];
}
