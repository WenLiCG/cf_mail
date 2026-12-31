import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Response} from 'miniflare';
import {local} from '../scripts/local.js';

const origin='https://mail.example.com';
const bindings={MAIL_CF_ADMIN:'test_cf',MAIL_RESEND_ADMIN:'re_admin_test'};
const domain='sample.org', address='hi@'+domain;
const zone={name:domain,id:'b'.repeat(32),account:{id:'a'.repeat(32)},status:'active'};
const info={id:'dom1',name:domain,status:'verified',capabilities:{sending:'enabled'}};
const ok=result=>Response.json({success:true,result});
const page=(...data)=>Response.json({data,has_more:false});

async function simulate(t,options) {
  const {mf,db}=await local(0,options);
  t.after(()=>mf.dispose());
  const post=(path,body)=>mf.dispatchFetch(origin+'/api/'+path,{
    method:'POST',headers:{Origin:origin,'X-Mail-Request':'1','Content-Type':'application/json'},body:JSON.stringify(body)
  });
  const config=async()=> (await mf.dispatchFetch(origin+'/api/config')).json();
  assert.equal((await post('mailboxes',{address})).status,200);
  return {db,config,post};
}

test('managed setup uses server credentials, adds only requested records and resumes after DNS delay',async t=>{
  const writes=[],auth=[],rules=[],dns=[];
  const records=[
    {record:'DKIM',name:'resend._domainkey',type:'TXT',value:'p=ABCDEFGHIJKLMNOPQRSTUVWXYZ'},
    {record:'SPF',name:'send',type:'MX',value:'feedback-smtp.ap-northeast-1.amazonses.com',priority:10},
    {record:'SPF',name:'send',type:'TXT',value:'v=spf1 include:amazonses.com ~all'},
    {record:'SPF',name:'rsend',type:'CNAME',value:'send.forge.rmta.net'}
  ];
  let found=false,verified=false;
  const {config,post,db}=await simulate(t,{bindings,outbound:async req=>{
    const url=new URL(req.url);
    const path=url.pathname.replace('/client/v4/zones/'+zone.id,'');
    auth.push([url.host,req.headers.get('Authorization')]);
    if(req.method!=='GET') {
      const body=await req.json();
      writes.push({path,body});
      if(path==='/email/routing/rules') {rules.push(body);return ok(body);}
      if(path==='/domains') {
        found=true;
        return Response.json({...info,status:'not_started',records});
      }
      if(path==='/dns_records/batch') {dns.push(...body.posts);return ok(body);}
      if(path==='/domains/dom1/verify') return Response.json({id:'dom1'});
      if(path==='/api-keys') return Response.json({id:'scope1',token:'re_local_sender'});
    } else {
      if(path==='/client/v4/zones') return ok(url.searchParams.get('name')===domain?[zone]:[]);
      if(path==='/email/routing') return ok({enabled:true,status:'ready'});
      if(path==='/email/routing/rules') return ok(rules);
      if(path==='/email/routing/rules/catch_all') return ok({enabled:false,matchers:[{type:'all'}],actions:[{type:'drop'}]});
      if(path==='/dns_records') return ok(dns.filter(r=>r.name===url.searchParams.get('name')));
      if(path==='/domains') return found?page(info):page();
      if(path==='/domains/dom1') return Response.json({...info,status:verified?'verified':'pending',records});
      if(path==='/api-keys') return page();
    }
    return new Response('',{status:500});
  }});
  const data={address,mode:'exact',enableRouting:true,writeDns:true,cfToken:'ignored',resendToken:'ignored'};
  const initial=await config();
  assert.deepEqual(initial.auto,{resend:true,cloudflare:true,domains:['example.com',domain]});
  assert.equal((await (await post('setup/routing',data)).json()).routing,'exact');
  const pending=await (await post('setup/sending',data)).json();
  assert.equal(pending.verified,false);
  assert.equal(pending.resumeId,info.id);
  const resume={address,writeDns:false,resumeId:pending.resumeId};
  assert.deepEqual(await (await post('setup/sending',resume)).json(),pending);
  assert.equal((await config()).mailboxes[1].send,'off');
  verified=true;
  for(let i=0;i<2;i++) {
    const next=await (await post('setup/sending',resume)).json();
    assert.equal(next.verified,true);
    assert.equal(next.resumeId,undefined);
    assert.doesNotMatch(JSON.stringify(next),/re_local_sender|test_cf|re_admin_test/);
  }
  assert.equal((await config()).mailboxes[1].keySource,'database');
  for(let i=0;i<2;i++) {
    assert.equal((await (await post('setup/routing',data)).json()).routing,'exact');
    assert.equal((await (await post('setup/sending',data)).json()).verified,true);
  }
  assert.deepEqual(writes.map(w=>w.path),['/email/routing/rules','/domains','/dns_records/batch','/domains/dom1/verify','/api-keys']);
  assert.equal(writes[2].body.posts.length,4);
  assert.equal(writes[4].body.domain_id,'dom1');
  assert.equal(writes[4].body.permission,'sending_access');
  const final=await config();
  assert.equal(final.mailboxes[1].keySource,'database');
  assert.equal(final.mailboxes[1].routing,'exact');
  assert.doesNotMatch(JSON.stringify(final),/re_local_sender|test_cf|re_admin_test/);
  assert.doesNotMatch((await db.prepare('SELECT sealed_key FROM sender_keys').first()).sealed_key,/re_local_sender/);
  for (const [host,header] of auth) assert.equal(header,'Bearer '+(host==='api.cloudflare.com'?bindings.MAIL_CF_ADMIN:bindings.MAIL_RESEND_ADMIN));
});

test('a verification poll accepts no extra options, runs under the domain lock and requires an active mailbox',async t=>{
  const resume={address,writeDns:false,resumeId:info.id};
  let hits=0;
  const {post,db}=await simulate(t,{bindings,outbound:async()=>{hits++;return ok([]);}});
  for (const changes of [
    {writeDns:true},{writeDns:undefined},{resumeId:null},{resumeId:''},{resumeId:42},{resumeId:'../users'},
    {resumeId:'a'.repeat(81)},{replaceDns:{}},{migration:{}},{resendToken:'other'},{cfToken:'other'}
  ]) assert.equal((await post('setup/sending',{...resume,...changes})).status,400);
  assert.equal((await post('setup/routing',resume)).status,400);
  assert.equal((await post('mailboxes/remove',resume)).status,400);
  await db.prepare('INSERT INTO setup_locks VALUES(?,?,?)').bind(domain,'other',Date.now()+60000).run();
  assert.equal((await post('setup/sending',resume)).status,409);
  await db.prepare('DELETE FROM setup_locks WHERE domain=?').bind(domain).run();
  assert.equal((await post('mailboxes/remove',{address})).status,200);
  assert.equal((await post('setup/sending',resume)).status,404);
  assert.equal(hits,0);
});

test('automatic continuation requires managed credentials for both providers',async t=>{
  for(const partial of [{MAIL_CF_ADMIN:'test_cf'},{MAIL_RESEND_ADMIN:'re_admin_test'}]) {
    let hits=0;
    const {post}=await simulate(t,{bindings:partial,outbound:async()=>{hits++;return ok([]);}});
    assert.equal((await post('setup/sending',{address,resumeId:info.id,writeDns:false})).status,403);
    assert.equal(hits,0);
  }
});

test('a domain outside this Cloudflare account cannot consume a team domain or key',async t=>{
  const calls=[];
  const {post}=await simulate(t,{bindings,outbound:async req=>{
    calls.push(req.method+' '+new URL(req.url).host);
    return ok([{...zone,account:{id:'c'.repeat(32)}}]);
  }});
  assert.equal((await post('setup/sending',{address,writeDns:false})).status,409);
  assert.equal((await post('setup/sending',{address,writeDns:false,resumeId:info.id})).status,409);
  assert.deepEqual(calls,['GET api.cloudflare.com','GET api.cloudflare.com']);
});

test('a stored Cloudflare credential cannot verify a third party Resend team',async t=>{
  let hits=0;
  const {post}=await simulate(t,{bindings:{MAIL_CF_ADMIN:'test_cf'},outbound:async()=>{hits++;return ok([]);}});
  assert.equal((await post('setup/sending',{address,writeDns:true,resendToken:'other'})).status,400);
  assert.equal(hits,0);
});

test('catch-all status is checked per address and never masks an independent forward',async t=>{
  const other='forward@'+domain;
  const {post,config}=await simulate(t,{bindings,outbound:async req=>{
    const path=new URL(req.url).pathname;
    if(path.endsWith('/zones')) return ok([zone]);
    if(path.endsWith('/routing')) return ok({enabled:true,status:'ready'});
    if(path.endsWith('/rules')) return ok([{enabled:true,matchers:[{type:'literal',field:'to',value:other}],
      actions:[{type:'forward',value:['other@example.net']}]}]);
    if(path.endsWith('/catch_all')) return ok({enabled:true,matchers:[{type:'all'}],actions:[{type:'worker',value:['g60-mail']}]});
    return new Response('',{status:500});
  }});
  await post('mailboxes',{address:other});
  const states=async()=> (await config()).mailboxes.slice(1).map(b=>b.routing);
  assert.equal((await post('setup/routing',{address,mode:'check'})).status,200);
  assert.deepEqual(await states(),['catch_all','unknown']);
  assert.equal((await post('setup/routing',{address:other,mode:'check'})).status,200);
  assert.deepEqual(await states(),['catch_all','unknown']);
});
