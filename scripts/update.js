import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { hostname } from './host.js';

// A code-only update for the existing protected installation. Leave secret
// values, domain records, mail routing and access policies on Cloudflare.
export async function updateWorker(request,account,source) {
  const path='/accounts/'+account+'/workers/scripts/g60-mail';
  const get=async (path,query)=>(await request({path,query,method:'GET'})).result;
  const current=async()=>{
    const versions=(await get(path+'/deployments')).deployments?.[0]?.versions;
    if (versions?.length!==1 || versions[0].percentage!==100 || !versions[0].version_id)
      throw new Error('Expected one active Worker version at 100%');
    return versions;
  };
  const complete=handlers=>['fetch','email'].every(handler=>handlers?.includes(handler));
  const bindingId=b=>b.id || b.database_id;
  const sameBinding=(a,b)=>{
    if (a.name!==b.name || a.type!==b.type) return false;
    if (a.type==='d1') return bindingId(a)===bindingId(b) && (!b.database_id || b.database_id===bindingId(a));
    if (a.type==='r2_bucket') return a.bucket_name===b.bucket_name && a.jurisdiction===b.jurisdiction;
    if (a.type==='plain_text') return a.text===b.text;
    if (a.type==='send_email') return a.destination_address===b.destination_address &&
      ['allowed_destination_addresses','allowed_sender_addresses'].every(k=>
        JSON.stringify(a[k]?.slice().sort())===JSON.stringify(b[k]?.slice().sort()));
    return true;
  };
  const settings=await get(path+'/settings');
  const domainList=await get('/accounts/'+account+'/workers/domains',{hostname});
  if (!domainList.some(d=>d.hostname===hostname && d.service==='g60-mail'))
    throw new Error('Unexpected worker target');
  const required={DB:'d1',STORAGE:'r2_bucket',ACCESS_ISSUER:'plain_text',ACCESS_AUD:'plain_text',
    FORWARDS:'secret_text',OWNERS:'secret_text',RESEND_KEYS:'secret_text',MAIL_SETUP:'secret_text'};
  if (!Object.entries(required).every(([name,type])=>settings.bindings.some(t=>t.name===name && t.type===type)))
    throw new Error('Missing bindings, stopping before upload');
  if (!settings.bindings.every(b=>
      (b.type!=='d1' || (bindingId(b) && (!b.database_id || bindingId(b)===b.database_id))) &&
      (b.type!=='r2_bucket' || b.bucket_name) &&
      (b.type!=='plain_text' || !b.name.startsWith('ACCESS_') || b.text)))
    throw new Error('Incomplete binding configuration, stopping before upload');
  const previous=await current();
  const bindings=settings.bindings.filter(t=>t.type!=='secret_text').map(({database_id,...entry})=>
    entry.type==='d1' ? {...entry,id:entry.id||database_id} : entry);
  const metadata={main_module:'worker.js',compatibility_date:settings.compatibility_date || '2026-12-16',
    compatibility_flags:settings.compatibility_flags || [],bindings,keep_bindings:['secret_text']};
  if (settings.observability) metadata.observability=settings.observability;
  const body=new FormData();
  body.append('metadata',new Blob([JSON.stringify(metadata)],{type:'application/json'}));
  body.append('worker.js',new Blob([source],{type:'application/javascript+module'}),'worker.js');
  const result=(await request({path,method:'PUT',body})).result;
  const after=await get(path+'/settings');
  if (after.bindings.length!==settings.bindings.length ||
      settings.bindings.some(b=>!after.bindings.some(x=>sameBinding(b,x))))
    throw new Error('Post-deployment binding verification failed');
  if (!complete(result.handlers) || !result.etag)
    throw new Error('Missing Worker handlers or upload ETag after deployment');
  const versions=await current();
  const active=versions[0].version_id;
  const version=await get(path+'/versions/'+active);
  if (active===previous[0].version_id || version.id!==active ||
      version.resources?.script?.etag!==result.etag || !complete(version.resources.script.handlers))
    throw new Error('Active version does not match the uploaded Worker');
  return {handlers:result.handlers,etag:result.etag,versions};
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
