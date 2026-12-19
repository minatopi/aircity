const categories = new Set(['auth','error','settings','register','delete']);
const send = (data,status=200) => Response.json(data,{status,headers:{'Cache-Control':'no-store'}});
function options(env) {
  const host=env.AXIOM_EDGE || 'us-east-1.aws.edge.axiom.co';
  const dataset=env.AXIOM_DATASET || 'aircity-audit';
  if (!['us-east-1.aws.edge.axiom.co','eu-central-1.aws.edge.axiom.co'].includes(host) || !/^[a-zA-Z0-9_-]+$/.test(dataset)) {
    throw new Error('Invalid Axiom configuration');
  }
  return {host,dataset};
}
export function auditEvents(request,response) {
  const {pathname} = new URL(request.url);
  const action = /^\/api\/(login|logout|register|account\/delete|dome|invite|avatar|admin\/session)$/.exec(pathname)?.[1];
  const events = [];
  const data = { action: action || 'request', status: response.status, method: request.method };
  if (request.method !== 'GET' && action) {
    let category = 'settings';
    if (['login','logout','admin/session'].includes(action)) category='auth';
    if (action==='register') category='register';
    if (action==='account/delete') category='delete';
    events.push({...data,category});
  }
  if (response.status >= 500 || (action && response.status >= 400)) events.push({...data,category:'error'});
  return events;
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
async function validKey(request,env) {
  const raw=request.headers.get('Authorization')?.match(/^Bearer ([\x21-\x7e]{32,256})$/)?.[1];
  if (!raw || (env.ADMIN_MONITOR_KEY?.length || 0) < 32) return false;
  const key=new TextEncoder();
  const a=new Uint8Array(await crypto.subtle.digest('SHA-256',key.encode(raw)));
  const b=new Uint8Array(await crypto.subtle.digest('SHA-256',key.encode(env.ADMIN_MONITOR_KEY)));
  let diff=0;
  for (let i=0;i<a.length;i++) diff|=a[i]^b[i];
  return diff===0;
}
export async function managementApi(request,env,url) {
  if (!await validKey(request,env)) return send({error:'管理キーを確認してください。'},401);
  if (url.pathname==='/api/admin/session' && request.method==='POST') return send({ok:true});
  if (request.method!=='GET') return send({},405);
  if (url.pathname==='/api/admin/cameras') {
    const room=url.searchParams.get('room') || 'commons';
    if (!/^[a-zA-Z0-9_-]{1,48}$/.test(room)) return send({error:'ルーム名が無効です。'},400);
    return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch('https://aircity.internal/camera');
  }
  if (url.pathname!=='/api/admin/logs') return send({},404);
  if (!env.AXIOM_QUERY_TOKEN) return send({error:'Axiom の読み取りトークンが未設定です。'},503);
  const category=url.searchParams.get('category');
  if (category && !categories.has(category)) return send({},400);
  try {
    const {host,dataset}=options(env);
    const response=await fetch('https://'+host+'/v1/query/_apl?format=tabular',{
      method:'POST',headers:{Authorization:'Bearer '+env.AXIOM_QUERY_TOKEN,'Content-Type':'application/json'},
      body:JSON.stringify({
        apl:"['"+dataset+"']"+(category?" | where category == '"+category+"'":"")+
          ' | project _time, category, action, status, method | sort by _time desc | limit 100',
        startTime:new Date(Date.now()-86400000).toISOString(),endTime:new Date().toISOString()
      })
    });
    if (!response.ok) return send({error:'Axiom の検索に失敗しました（HTTP '+response.status+'）。'},502);
    const {tables}=await response.json();
    const table=tables?.[0];
    const names=table?.fields?.map(field=>field.name) || [];
    const rows=(table?.columns?.[0] || []).map((_,i)=>Object.fromEntries(names.map((name,j)=>[name,table.columns[j]?.[i]])));
    return send({rows});
  } catch { return send({error:'Axiom に接続できません。'},502); }
}
