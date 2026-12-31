import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Response} from 'miniflare';
import {local} from '../scripts/local.js';

const origin='https://mail.example.com', domain='sample.org', address='hi@'+domain;
const zone={name:domain,id:'b'.repeat(32),account:{id:'a'.repeat(32)},status:'active'};
const oldSpf='v=spf1 +a +mx +ip4:192.0.2.1 +include:relay.mailchannels.net ~all';
const required=[
  ...[70,5,49].map((priority,i)=>({type:'MX',name:domain,priority,content:'route'+(i+1)+'.mx.cloudflare.net.'})),
  {type:'TXT',name:domain,content:'"v=spf1 include:_spf.mx.cloudflare.net ~all"'},
  {type:'TXT',name:'cf2024-1._domainkey.'+domain,content:'"v=DKIM1; h=sha256; k=rsa; p='+'A'.repeat(392)+'"'}
];
const exact={address,mode:'exact',enableRouting:true};
const ok=result=>Response.json({success:true,result});

async function fixture(t,managed=true,conflictAfterBackup=false) {
  const mx={id:'1'.repeat(32),name:domain,type:'MX',content:domain,priority:0,ttl:1};
  const spf={id:'2'.repeat(32),name:domain,type:'TXT',content:oldSpf,ttl:1};
  const other={id:'3'.repeat(32),name:domain,type:'TXT',content:'unrelated-site-verification',ttl:1};
  let records=[mx,spf,other], enabled=false;
  const writes=[],rules=[];
  const {mf,bucket}=await local(0,{
    bindings:managed?{MAIL_CF_ADMIN:'managed_fixture'}:{},
    outbound:async req=>{
      const url=new URL(req.url);
      const path=url.pathname.replace('/client/v4/zones/'+zone.id,'');
      if(req.method!=='GET') writes.push({method:req.method,path,body:await req.json().catch(()=>null)});
      if(url.origin!=='https://api.cloudflare.com') return new Response('',{status:400});
      if(req.method==='GET') {
        if(path==='/client/v4/zones') return ok(url.searchParams.get('name')===domain?[zone]:[]);
        if(path==='/email/routing') return ok({enabled,status:enabled?'ready':'unconfigured'});
        if(path==='/email/routing/rules') {
          if(conflictAfterBackup && (await bucket.list({prefix:'mx-backup/'+domain+'/'})).objects.length)
            return ok([{enabled:true,matchers:[{type:'literal',field:'to',value:address}],
              actions:[{type:'forward',value:['elsewhere@example.org']}]}]);
          return ok(rules);
        }
        if(path==='/email/routing/rules/catch_all') return ok({enabled:false,source:'api',matchers:[{type:'all'}],actions:[{type:'drop'}]});
        if(path==='/email/routing/dns') return ok(required);
        if(path==='/dns_records') return ok(records.filter(r=>r.name===url.searchParams.get('name')));
      }
      if(req.method==='POST'&&path==='/dns_records/batch') {
        const {deletes=[],patches=[]}=writes.at(-1).body;
        const {objects}=await bucket.list({prefix:'mx-backup/'+domain+'/'});
        writes.at(-1).backedUp=objects.length===1;
        records=records.filter(r=>!deletes.some(d=>r.id===d.id));
        for(const patch of patches) Object.assign(records.find(r=>r.id===patch.id),patch);
        return ok({deletes,patches,posts:[],puts:[]});
      }
      if(req.method==='POST'&&path==='/email/routing/dns') {
        if(records.some(r=>r.type==='MX')) return new Response('',{status:409});
        enabled=true;
        records.push(...required.filter(r=>r.type==='MX'||r.name!==domain)
          .map((r,i)=>({...r,id:(i+4).toString().repeat(32),ttl:1})));
        return ok([]);
      }
      if(req.method==='POST'&&path==='/email/routing/rules'&&enabled) {
        rules.push(writes.at(-1).body);
        return ok(rules.at(-1));
      }
      return new Response('',{status:405});
    }
  });
  t.after(()=>mf.dispose());
  async function post(path,body,blocked=false) {
    const res=await mf.dispatchFetch(origin+'/api/'+path,{
      method:'POST',headers:{Origin:origin,'X-Mail-Request':'1','Content-Type':'application/json'},body:JSON.stringify(body)
    });
    const result=await res.json();
    assert.ok(blocked?res.status>=400&&res.status<500:res.status===200,path+' '+res.status+' '+(result.error||''));
    assert.doesNotMatch(JSON.stringify(result),/managed_fixture|unrelated-site-verification/);
    return result;
  }
  await post('mailboxes',{address});
  return {post,writes,mx,spf};
}

test('confirmed MX migration backs up first, merges SPF and routes only the selected address',async t=>{
  const {post,writes,mx,spf}=await fixture(t);
  const preview=await post('setup/mx-preview',{address});
  assert.equal(preview.domain,domain);
  assert.deepEqual(preview.addresses,[address]);
  assert.equal(preview.oldSpf,oldSpf);
  assert.equal(preview.newSpf.replace('include:_spf.mx.cloudflare.net ','').trim(),oldSpf);
  assert.deepEqual(preview.oldMx.map(r=>[r.content,r.priority,r.ttl]),[[domain,0,1]]);
  assert.deepEqual(preview.newMx.map(r=>r.priority).sort((a,b)=>a-b),[5,49,70]);
  assert.ok(preview.fingerprint);
  assert.equal(writes.length,0);
  const migration={domain,fingerprint:preview.fingerprint};
  const result=await post('setup/routing',{...exact,migration});
  assert.equal(result.routing,'exact');
  assert.ok(writes.every(w=>w.method==='POST'));
  assert.deepEqual(writes.map(r=>r.path),['/dns_records/batch','/email/routing/dns','/email/routing/rules']);
  assert.equal(writes[0].backedUp,true);
  const batch=writes[0].body;
  assert.deepEqual(batch.deletes,[{id:mx.id}]);
  assert.equal((batch.posts||[]).length+(batch.puts||[]).length,0);
  assert.deepEqual(batch.patches.map(p=>p.id),[spf.id]);
  assert.equal(batch.patches[0].content.replace(/^"|"$/g,''),preview.newSpf);
  assert.deepEqual(writes[2].body.matchers,[{type:'literal',field:'to',value:address}]);
  assert.deepEqual(writes[2].body.actions,[{type:'worker',value:['g60-mail']}]);
  const backup=await post('setup/mx-backup',{address});
  assert.ok(backup.createdAt>0);
  for(const key of ['domain','oldMx','newMx','oldSpf','newSpf','addresses']) assert.deepEqual(backup[key],preview[key]);
  await post('setup/mx-backup',{address:'hello@example.com'},true);
  assert.equal(writes.length,3);
});

test('no default overwrite and no writes for a stale or mismatched MX confirmation',async t=>{
  const {post,writes,mx,spf}=await fixture(t);
  const {fingerprint}=await post('setup/mx-preview',{address});
  const migration={domain,fingerprint};
  await post('setup/routing',exact,true);
  for(const override of [
    {migration:{domain:'other.org',fingerprint}},{migration:{domain,fingerprint:'altered'}},
    {mode:'check'},{mode:'catch_all',replaceDrop:true},{enableRouting:false}
  ]) await post('setup/routing',{...exact,migration,...override},true);
  mx.content='mx2.sample.org';
  await post('setup/routing',{...exact,migration},true);
  mx.content=domain;
  spf.content='v=spf1 +a -all';
  await post('setup/routing',{...exact,migration},true);
  spf.content=oldSpf;
  await post('mailboxes',{address:'new@'+domain});
  await post('setup/routing',{...exact,migration},true);
  await post('mailboxes/remove',{address});
  await post('setup/mx-preview',{address},true);
  await post('setup/routing',{...exact,migration},true);
  assert.deepEqual(writes,[]);
});

test('a competing route discovered after backup stops MX cutover before the first write',async t=>{
  const {post,writes}=await fixture(t,true,true);
  const {fingerprint}=await post('setup/mx-preview',{address});
  await post('setup/routing',{...exact,migration:{domain,fingerprint}},true);
  assert.deepEqual(writes,[]);
  assert.equal((await post('setup/mx-backup',{address})).domain,domain);
});

test('temporary credentials cannot migrate mail service for a whole domain',async t=>{
  const {post,writes}=await fixture(t,false);
  const cfToken='temporary_fixture';
  await post('setup/mx-preview',{address,cfToken},true);
  await post('setup/routing',{...exact,cfToken,migration:{domain,fingerprint:'forged'}},true);
  assert.deepEqual(writes,[]);
});
