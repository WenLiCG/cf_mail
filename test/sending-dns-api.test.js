import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Response} from 'miniflare';
import {local} from '../scripts/local.js';

const origin='https://mail.example.com', domain='example.com', address='hello@'+domain;
const preview='setup/sending-preview', send='setup/sending';
const release='mailboxes/resend-preview', remove='mailboxes/remove';
const managed={MAIL_CF_ADMIN:'fixture_cf',MAIL_RESEND_ADMIN:'re_fixture_admin'};
const replace=({fingerprint})=>({address,writeDns:true,replaceDns:{domain,fingerprint}});
const cleanup=({fingerprint})=>({domain,releaseResend:{domain,fingerprint,cleanupDns:true}});
const dkim='p='+'A'.repeat(216), mx='feedback-smtp.ap-northeast-1.amazonses.com';
const spf='v=spf1 include:amazonses.com ~all', alias='send.forge.rmta.net';
const ok=result=>Response.json({success:true,result});
const failure=()=>Response.json({message:'fixture_cf'},{status:503});
const record=(name,type,content,priority)=>({
  id:crypto.randomUUID().replaceAll('-',''), name,type,content,priority,ttl:300,proxied:false
});

async function fixture(t,bindings={}) {
  const zone={name:domain,id:'b'.repeat(32),account:{id:'a'.repeat(32)},status:'active'};
  const info={id:crypto.randomUUID(),name:domain,status:'not_started',
    capabilities:{sending:'enabled',receiving:'disabled'},records:[
      {record:'DKIM',name:'resend._domainkey',type:'TXT',value:dkim},
      {record:'SPF',name:'send',type:'MX',value:mx,priority:10},
      {record:'SPF',name:'send',type:'TXT',value:spf},
      {record:'SPF',name:'rsend',type:'CNAME',value:alias}
    ]};
  const root=record(domain,'MX','route1.mx.cloudflare.net',20);
  const key=record('resend._domainkey.'+domain,'TXT','"p='+'B'.repeat(216)+'"');
  const bounce=record('send.'+domain,'MX','feedback-smtp.us-east-1.amazonses.com',10);
  const policy=record('send.'+domain,'TXT','"'+spf+'"');
  const state={found:true,records:[root,key,bounce,policy],writes:[],batches:[]};
  const {mf,db,bucket}=await local(0,{
    bindings:{...managed,RESEND_KEYS:'{}',...bindings},
    async outbound(req) {
      const {host,pathname,searchParams}=new URL(req.url);
      const auth=req.headers.get('Authorization'), read=req.method==='GET';
      if (read && ['dns.google','cloudflare-dns.com'].includes(host)) {
        const name=searchParams.get('name'), type=searchParams.get('type');
        const visible=state.publicRecords||state.records;
        const answers=visible.filter(r=>r.name===name && r.type===type);
        return Response.json({Status:answers.length ? 0 : 3,Answer:answers.map(r=>({
          name,type:({MX:15,TXT:16,CNAME:5})[type],data:(r.priority ? r.priority+' ' : '')+r.content
        }))});
      }
      if (!read) {
        state.writes.push(req.method+' '+pathname.replace('/client/v4/zones/'+zone.id,''));
        if (state.writes.length===1) state.backedUp=(await backups()).length>0;
      }
      if (host==='api.resend.com' && auth==='Bearer '+managed.MAIL_RESEND_ADMIN) {
        if (read && pathname==='/domains') return Response.json({data:state.found?[info]:[],has_more:false});
        if (state.found && pathname==='/domains/'+info.id) {
          if (read) return Response.json(info);
          if (req.method==='DELETE') {
            if (state.failDelete) return failure();
            state.found=false;
            state.onDelete?.();
            return Response.json({object:'domain',id:info.id,deleted:true});
          }
        }
        if (req.method==='POST' && pathname==='/domains/'+info.id+'/verify') {
          info.status='pending';
          return Response.json({id:info.id});
        }
      }
      if (host==='api.cloudflare.com' && auth==='Bearer '+managed.MAIL_CF_ADMIN) {
        const path=pathname.replace('/client/v4/zones/'+zone.id,'');
        if (read && path==='/client/v4/zones') return ok(searchParams.get('name')===domain?[zone]:[]);
        if (read && path==='/dns_records') return ok(state.records.filter(r=>r.name===searchParams.get('name')));
        if (req.method==='POST' && path==='/dns_records/batch') {
          const body=await req.json();
          state.batches.push(body);
          if (state.failDns) return failure();
          const {deletes=[],patches=[],posts=[]}=body;
          state.records=state.records.filter(r=>!deletes.some(d=>d.id===r.id));
          const updated=patches.map(p=>Object.assign(state.records.find(r=>r.id===p.id),p));
          const added=posts.map(p=>({...record(p.name,p.type,p.content,p.priority),...p}));
          state.records.push(...added);
          return ok({deletes,patches:updated,posts:added,puts:[]});
        }
      }
      return new Response('',{status:405});
    }
  });
  t.after(()=>mf.dispose());
  async function api(path,input,blocked=false) {
    const res=await mf.dispatchFetch(origin+'/api/'+path,input?{
      method:'POST',headers:{Origin:origin,'X-Mail-Language':'zh-CN','X-Mail-Request':'1','Content-Type':'application/json'},
      body:JSON.stringify(input)
    }:{});
    const data=await res.json();
    assert.doesNotMatch(JSON.stringify(data),/fixture_cf|re_fixture_admin/);
    assert.ok(blocked ? !res.ok && res.status!==500 : res.ok, path+' '+res.status+' '+(data.error||''));
    return data;
  }
  const backups=async()=> (await bucket.list({prefix:'sending-dns-backup/'+domain+'/'})).objects;
  return {api,db,state,zone,info,root,key,bounce,policy,backups};
}

test('the explicit comparison catches stale but syntactically valid DKIM and MX without exposing DNS values',async t=>{
  const {api,state,info}=await fixture(t);
  const path='dns?domain='+domain;
  const formatOnly=await api(path);
  assert.ok(formatOnly.dkim && formatOnly.returnMx);
  const checked=await api(path+'&compare=1');
  assert.equal(checked.resendCheck,'matched');
  assert.deepEqual(checked.requiredSending,['dkim','spf','returnMx','rsend']);
  assert.deepEqual(checked.sources,{mx:'cloudflare',dkim:'conflict',spf:'cloudflare',returnMx:'conflict',rsend:'missing'});
  assert.equal(checked.dkim,false);
  assert.equal(checked.returnMx,false);
  assert.doesNotMatch(JSON.stringify(checked),/p=|feedback-smtp|AAAAAAAA|BBBBBBBB/);
  info.capabilities.receiving='enabled';
  assert.equal((await api(path+'&compare=1')).resendCheck,'unavailable');
  assert.deepEqual(state.writes,[]);
});

test('DNS readiness follows the provider record set and ignores unrelated optional aliases',async t=>{
  const {api,state,info,key,bounce}=await fixture(t);
  key.content=dkim;
  bounce.content=mx;
  const aliasRecord=info.records.pop();
  const path='dns?domain='+domain+'&compare=1';
  for (const unrelated of [false,true]) {
    if (unrelated) state.records.push(record('rsend.'+domain,'CNAME','elsewhere.example.org'));
    const data=await api(path);
    assert.equal(data.resendCheck,'matched');
    assert.deepEqual(data.requiredSending,['dkim','spf','returnMx']);
    assert.deepEqual(data.sources,{mx:'cloudflare',dkim:'cloudflare',spf:'cloudflare',returnMx:'cloudflare'});
    assert.equal(data.rsend,undefined);
  }
  info.records.push(aliasRecord);
  const required=await api(path);
  assert.deepEqual(required.requiredSending,['dkim','spf','returnMx','rsend']);
  assert.equal(required.sources.rsend,'conflict');
  assert.equal(required.rsend,false);
  aliasRecord.name='mail';
  const unsupported=await api(path);
  assert.equal(unsupported.resendCheck,'unavailable');
  assert.equal(unsupported.requiredSending,undefined);
  assert.deepEqual(state.writes,[]);
});

test('a verified domain still permits explicit create-only DNS repair and blocks conflicts',async t=>{
  const {api,state,info,key,bounce}=await fixture(t,{RESEND_KEYS:JSON.stringify({[domain]:'fixture'})});
  info.status='verified';
  const write={address,writeDns:true};
  await api(send,write,true);
  assert.deepEqual(state.writes,[]);
  key.content=dkim;
  bounce.content=mx;
  const plan=await api(preview,{address});
  assert.deepEqual(plan.rows.filter(r=>r.action==='add').map(r=>r.name),['rsend.'+domain]);
  assert.ok((await api(send,{address,writeDns:false})).verified);
  assert.ok((await api(send,{address,writeDns:false,resumeId:info.id})).verified);
  assert.deepEqual(state.writes,[]);
  assert.ok((await api(send,write)).verified);
  assert.ok((await api(send,write)).verified);
  assert.deepEqual(state.writes,['POST /dns_records/batch']);
  assert.deepEqual(Object.keys(state.batches[0]),['posts']);
  assert.deepEqual(state.batches[0].posts.map(r=>r.name),['rsend.'+domain]);
  assert.ok((await api('dns?domain='+domain+'&compare=1')).rsend);
});

test('DNS replacement requires both managed credentials, even with valid temporary tokens',async t=>{
  for (const missing of Object.keys(managed)) {
    const {api,state}=await fixture(t,{[missing]:''});
    const tokens={cfToken:managed.MAIL_CF_ADMIN,resendToken:managed.MAIL_RESEND_ADMIN};
    await api(preview,{address,...tokens},true);
    await api(send,{...replace({fingerprint:'forged'}),...tokens},true);
    await api(release,{domain,cleanupDns:true,...tokens},true);
    assert.deepEqual(state.writes,[]);
  }
});

test('a single confirmed batch repairs reissued DKIM and regional MX and adds only the missing alias',async t=>{
  const {api,state,key,bounce,root,policy,info,backups}=await fixture(t);
  const untouched=structuredClone([root,policy]);
  assert.match((await api(send,{address,writeDns:true},true)).error,/冲突/);
  const plan=await api(preview,{address});
  assert.equal(plan.domain,domain);
  assert.deepEqual(plan.rows.map(row=>row.action).sort(),['add','keep','replace','replace']);
  assert.deepEqual(state.writes,[]);
  assert.equal((await backups()).length,0);
  state.publicRecords=structuredClone(state.records);
  const pending=await api(send,replace(plan));
  assert.equal(pending.resumeId,info.id);
  assert.equal(pending.dnsSummary,'已更新 2 条、补齐 1 条发信 DNS。');
  assert.match(pending.message,/已更新 2 条、补齐 1 条/);
  assert.equal((await api(send,{address,writeDns:false,resumeId:info.id})).resumeId,info.id);
  assert.deepEqual(state.writes,['POST /dns_records/batch','POST /domains/'+info.id+'/verify']);
  const [batch]=state.batches;
  assert.deepEqual(batch.patches.map(p=>p.id).sort(),[key.id,bounce.id].sort());
  assert.equal((batch.deletes||[]).length+(batch.puts||[]).length,0);
  assert.equal(batch.posts.length,1);
  assert.equal(key.content,'"'+dkim+'"');
  assert.equal(bounce.content,mx);
  assert.deepEqual(state.records.filter(r=>[root.id,policy.id].includes(r.id)),untouched);
  assert.ok(state.records.some(r=>r.name==='rsend.'+domain && r.type==='CNAME' && r.content===alias && !r.proxied));
  assert.equal(state.backedUp,true);
  const backup=await api('setup/sending-backup',{domain});
  assert.equal(backup.mode,'replace');
  assert.deepEqual(backup.rows,plan.rows);
  assert.equal(backup.snapshot.records.find(r=>r.type==='MX').before.content,'feedback-smtp.us-east-1.amazonses.com');
  const waiting=await api('dns?domain='+domain+'&compare=1');
  assert.equal(waiting.sources.dkim,'configured');
  assert.equal(waiting.sources.returnMx,'configured');
  state.publicRecords=null;
  const now=await api('dns?domain='+domain+'&compare=1');
  assert.ok(now.mx && now.dkim && now.spf && now.returnMx && now.rsend);
  state.publicRecords=structuredClone(state.records);
  state.records=state.records.filter(r=>r.id!==key.id);
  const cached=await api('dns?domain='+domain+'&compare=1');
  assert.equal(cached.sources.dkim,'missing');
  assert.equal(cached.dkim,false);
});

test('DNS preview and confirmation reject a different account, absent or changed Resend domain and stale DNS',async t=>{
  const {api,state,zone,info,key,root}=await fixture(t);
  const plan=await api(preview,{address});
  const request=replace(plan);
  await api(send,replace({fingerprint:'1.'+plan.fingerprint.split('.')[1]}),true);
  await api(send,{...request,writeDns:false},true);
  await api(send,{...request,replaceDns:{...request.replaceDns,domain:'other.example'}},true);
  await api(send,{...replace({fingerprint:'forged'}),records:[{...root,content:'other.example'}]},true);
  key.content='"p='+'C'.repeat(216)+'"';
  await api(send,request,true);
  key.content='"p='+'B'.repeat(216)+'"';
  info.id=crypto.randomUUID();
  await api(send,request,true);
  info.capabilities.receiving='enabled';
  await api(preview,{address},true);
  info.capabilities.receiving='disabled';
  state.found=false;
  await api(preview,{address},true);
  await api(send,request,true);
  state.found=true;
  zone.account.id='c'.repeat(32);
  await api(preview,{address},true);
  assert.deepEqual(state.writes,[]);
});

test('cleanup requires a distinct preview and only deletes records matching the released domain',async t=>{
  const {api,state,info,policy}=await fixture(t);
  const kept=structuredClone(state.records.filter(r=>r.id!==policy.id));
  await api(remove,cleanup(await api(release,{domain})),true);
  const plan=await api(release,{domain,cleanupDns:true});
  assert.deepEqual(plan.rows.filter(r=>r.action==='delete').map(r=>[r.name,r.type]),[[policy.name,'TXT']]);
  policy.content='"v=spf1 -all"';
  await api(remove,cleanup(plan),true);
  policy.content='"'+spf+'"';
  assert.deepEqual(state.writes,[]);
  await api(remove,cleanup(plan));
  assert.deepEqual(state.writes,['DELETE /domains/'+info.id,'POST /dns_records/batch']);
  assert.deepEqual(state.batches[0].deletes,[{id:policy.id}]);
  assert.deepEqual(state.records,kept);
  assert.equal(state.backedUp,true);
  assert.equal((await api('setup/sending-backup',{domain})).mode,'cleanup');
  await api('setup/sending-backup',{domain:'unregistered.org'},true);
});

test('failed Resend deletion preserves DNS and mailbox, later DNS failure still retires local credentials',async t=>{
  const {api,db,state,info}=await fixture(t);
  await db.prepare('INSERT INTO sender_keys(domain,sealed_key,updated_at) VALUES(?,?,?)').bind(domain,'fixture',1).run();
  const unchanged=structuredClone(state.records);
  state.failDelete=true;
  await api(remove,cleanup(await api(release,{domain,cleanupDns:true})),true);
  assert.deepEqual(state.writes,['DELETE /domains/'+info.id]);
  assert.equal((await api('config')).mailboxes[0].keySource,'database');
  state.failDelete=false;
  state.failDns=true;
  const result=await api(remove,cleanup(await api(release,{domain,cleanupDns:true})));
  assert.equal(result.dnsCleanupFailed,true);
  assert.match(result.message,/DNS 清理失败/);
  assert.equal(state.batches.length,1);
  assert.deepEqual(state.records,unchanged);
  const config=await api('config');
  assert.deepEqual(config.mailboxes,[]);
  assert.equal(config.archived[0].released,true);
  assert.equal(await db.prepare('SELECT domain FROM sender_keys WHERE domain=?').bind(domain).first(),null);
});

test('a concurrent DNS edit during Resend deletion aborts the stale cleanup batch',async t=>{
  const {api,state,info,policy}=await fixture(t);
  state.onDelete=()=>{ policy.content='"v=spf1 -all"'; };
  const result=await api(remove,cleanup(await api(release,{domain,cleanupDns:true})));
  assert.equal(result.dnsCleanupFailed,true);
  assert.deepEqual(state.writes,['DELETE /domains/'+info.id]);
  assert.ok(state.records.includes(policy));
  assert.deepEqual((await api('config')).mailboxes,[]);
});
