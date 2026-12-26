import test from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/mailbox.js';

const domain = 'example.com', accountId = 'a'.repeat(32), zoneId = 'b'.repeat(32);
const records = {
  mx: {name:domain, type:'MX', content:'route1.mx.cloudflare.net', priority:15},
  dkim: {name:'resend._domainkey.'+domain, type:'TXT', content:'"p=ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"'},
  spf: {name:'send.'+domain, type:'TXT', content:'"v=spf1 include:amazonses.com ~all"'},
  returnMx: {name:'send.'+domain, type:'MX', content:'feedback-smtp.ap-northeast-1.amazonses.com', priority:10},
  rsend: {name:'rsend.'+domain, type:'CNAME', content:'send.forge.rmta.net', proxied:false}
};
const types = {MX:15, TXT:16, CNAME:5};
const absent = () => Response.json({Status:3});
function answer(key) {
  const {name,type,content,priority} = records[key];
  const data = type==='TXT' ? content : (priority ? priority+' ' : '')+content+'.';
  return Response.json({Status:0,Answer:[{name:name+'.',type:types[type],data,TTL:300}]});
}

function fixture(t, {lookup, zoneAccount=accountId, domains=['*'], token='test_cf', registered=true}) {
  const calls = [];
  const env = {
    MAIL_CF_ADMIN:token, MAIL_SETUP:JSON.stringify({accountId,domains}),
    DB:{prepare(sql) {
      assert.match(sql,/^SELECT .*mailboxes/i);
      return {bind:()=>({first:async()=>registered ? {found:1} : null})};
    }}
  };
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    const req = new Request(url,init);
    const {origin,pathname,searchParams} = new URL(req.url);
    const name = searchParams.get('name'), type = searchParams.get('type');
    const key = Object.keys(records).find(k=>records[k].name===name && records[k].type===type);
    calls.push({origin,pathname,name,key,method:req.method,auth:req.headers.get('Authorization')});
    if (origin==='https://cloudflare-dns.com' && pathname==='/dns-query') return lookup(key,'cloudflare');
    if (origin==='https://dns.google' && pathname==='/resolve') return lookup(key,'google');
    if (origin==='https://api.cloudflare.com' && pathname==='/client/v4/zones')
      return Response.json({success:true,result:[{id:zoneId,name:domain,status:'active',account:{id:zoneAccount}}]});
    if (origin==='https://api.cloudflare.com' && pathname==='/client/v4/zones/'+zoneId+'/dns_records')
      return Response.json({success:true,result:Object.values(records).filter(r=>r.name===name && (!type || type===r.type))});
    return new Response(null,{status:403});
  });
  t.after(()=>{
    for (const call of calls) {
      assert.equal(call.method,'GET');
      assert.equal(call.auth,call.origin==='https://api.cloudflare.com' ? 'Bearer '+token : null);
      assert.ok(!call.pathname.includes('dns_records') || Object.values(records).some(r=>r.name===call.name));
    }
  });
  async function check() {
    const result = await handle(new Request('https://mail.example.com/api/dns?domain='+domain),env);
    assert.equal(result.status,200);
    const data = await result.json();
    assert.doesNotMatch(JSON.stringify(data),/test_cf|ABCDEFGHIJKLMNOPQRSTUVWXYZ/);
    for (const key of Object.keys(records)) {
      assert.equal(data[key],['cloudflare','google'].includes(data.sources[key]),key);
    }
    return data.sources;
  }
  return {check,calls};
}

test('four cached negatives are resolved by Google without repeating the successful MX lookup',async t=>{
  const {check,calls} = fixture(t,{lookup:(key,source)=>key==='mx'||source==='google' ? answer(key) : absent()});
  assert.deepEqual(await check(),{mx:'cloudflare',dkim:'google',spf:'google',returnMx:'google',rsend:'google'});
  assert.deepEqual(calls.filter(c=>c.origin==='https://dns.google').map(c=>c.key).sort(),['dkim','returnMx','rsend','spf']);
  assert.equal(calls.length,9);
});

test('Cloudflare zone records that are not publicly visible are configured, never a public pass',async t=>{
  const {check,calls} = fixture(t,{lookup:key=>key==='mx' ? answer(key) : absent()});
  assert.deepEqual(await check(),{mx:'cloudflare',dkim:'configured',spf:'configured',returnMx:'configured',rsend:'configured'});
  assert.ok(!calls.some(c=>c.pathname.endsWith('/dns_records') && c.name===domain));
});

test('a resolver failure and a wrong CNAME do not erase the other three results',async t=>{
  const {check,calls} = fixture(t,{token:'',lookup:key=>{
    if (key==='spf') return new Response(null,{status:503});
    if (key==='rsend') return Response.json({Status:0,Answer:[{type:5,name:records.rsend.name+'.',data:'wrong.example.com.'}]});
    return answer(key);
  }});
  assert.deepEqual(await check(),{mx:'cloudflare',dkim:'cloudflare',spf:'error',returnMx:'cloudflare',rsend:'missing'});
  assert.ok(!calls.some(c=>c.origin==='https://api.cloudflare.com'));
});

test('the private lookup respects the domain scope',async t=>{
  const {check,calls} = fixture(t,{domains:['other.net'],lookup:absent});
  assert.equal((await check()).mx,'missing');
  assert.ok(!calls.some(c=>c.origin==='https://api.cloudflare.com'));
});

test('a zone owned by a different account cannot supply private DNS results',async t=>{
  const {check,calls} = fixture(t,{zoneAccount:'c'.repeat(32),lookup:absent});
  assert.ok(!Object.values(await check()).includes('configured'));
  assert.ok(calls.some(c=>c.pathname==='/client/v4/zones'));
  assert.ok(!calls.some(c=>c.pathname.endsWith('/dns_records')));
});

test('an unregistered domain triggers no DNS or management requests',async t=>{
  const {check,calls} = fixture(t,{registered:false,lookup:absent});
  await assert.rejects(check,error=>error.status===400 || error.status===404);
  assert.deepEqual(calls,[]);
});
