import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { hostname } from './host.js';

// A code-only update for the existing protected installation. Leave secret
// values, domain records, mail routing and access policies on Cloudflare.
export async function updateWorker(request,account,source) {
  const path='/accounts/'+account+'/workers/scripts/g60-mail';
  const get=async (path,query)=>(await request({path,query,method:'GET'})).result;
  const settings=await get(path+'/settings');
  const domainList=await get('/accounts/'+account+'/workers/domains',{hostname});
  if (!domainList.some(d=>d.hostname===hostname && d.service==='g60-mail'))
    throw new Error('Unexpected worker target');
  const required={DB:'d1',STORAGE:'r2_bucket',ACCESS_ISSUER:'plain_text',ACCESS_AUD:'plain_text',
    FORWARDS:'secret_text',OWNERS:'secret_text',RESEND_KEYS:'secret_text',MAIL_SETUP:'secret_text'};
  if (!Object.entries(required).every(([name,type])=>settings.bindings.some(t=>t.name===name && t.type===type)))
    throw new Error('Missing bindings, stopping before upload');
  const bindings=settings.bindings.filter(t=>t.type!=='secret_text').map(({database_id,...entry})=>entry);
  const metadata={main_module:'worker.js',compatibility_date:'2026-12-16',bindings,
    keep_bindings:['secret_text'],observability:{enabled:false}};
  const body=new FormData();
  body.append('metadata',new Blob([JSON.stringify(metadata)],{type:'application/json'}));
  body.append('worker.js',new Blob([source],{type:'application/javascript+module'}),'worker.js');
  const result=(await request({path,method:'PUT',body})).result;
  const after=await get(path+'/settings');
  if (settings.bindings.some(b=>!after.bindings.some(x=>b.type===x.type && b.name===x.name)))
    throw new Error('Post-deployment binding verification failed');
  const {deployments}=await get(path+'/deployments');
  return {handlers:result.handlers,etag:result.etag,versions:deployments[0].versions};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token}=process.env;
  if (!token || !/^[a-f0-9]{32}$/.test(account)) throw new Error('Missing Cloudflare account or token');
  const request=async({path,method,body,query})=>{
    const url=new URL('https://api.cloudflare.com/client/v4'+path);
    if(query) url.search=new URLSearchParams(query).toString();
    const res=await fetch(url,{method,body,redirect:'error',
      headers:{Authorization:'Bearer '+token}});
    if(!res.ok) throw new Error('Cloudflare HTTP '+res.status);
    const data=await res.json();
    if(!data.success) throw new Error('Cloudflare API request failed');
    return data;
  };
  const source=await readFile(new URL('../dist/worker.js',import.meta.url),'utf8');
  if (hostname==='mail.example.com' || !source.includes(JSON.stringify('https://'+hostname)))
    throw new Error('Check mail.local.json and rebuild before deploying');
  console.log(await updateWorker(request,account,source));
}
