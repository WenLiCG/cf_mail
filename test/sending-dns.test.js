import test from 'node:test';
import assert from 'node:assert/strict';
import { configureSendingDns, prepareSendingDns } from '../src/cloudflare.js';

const domain = 'example.org';
const id = n => String(n).repeat(32);
const accountId = id('a');
const token = 'mock_authorization';
const zone = {id:id('b'),name:domain,account:{id:accountId},status:'active'};
const dkim = 'p='+'A'.repeat(216);
const oldDkim = 'p='+'B'.repeat(216);
const tokyo = 'feedback-smtp.ap-northeast-1.amazonses.com';
const virginia = 'feedback-smtp.us-east-1.amazonses.com';
const records = [
  {name:'resend._domainkey',type:'TXT',value:dkim},
  {name:'send',type:'MX',value:tokyo,priority:10},
  {name:'send',type:'TXT',value:'v=spf1 include:amazonses.com ~all'},
  {name:'rsend',type:'CNAME',value:'send.forge.rmta.net'}
];
const options = {accountId,token,domain,records};
const prepare = (mode='replace',extra={}) => prepareSendingDns({...options,mode,...extra});
const key = (r) => r.name+'/'+r.type;
const by = (plan,index) => plan.rows.find(r=>key(r)===records[index].name+'.'+domain+'/'+records[index].type);

function mock(t) {
  const dns = records.map(({type,name,value,priority},index)=>({
    id:id(index+1),name:name+'.'+domain,type,priority,ttl:600,proxied:false,
    content:type==='TXT' ? '"'+value+'"' : value
  }));
  const state = {dns,writes:[],reads:[],zone};
  t.mock.method(globalThis,'fetch',async (input,init)=>{
    const url = new URL(input);
    const ok = result => Response.json({success:true,result});
    if (url.pathname==='/client/v4/zones') return ok([state.zone]);
    const path = '/client/v4/zones/'+state.zone.id+'/dns_records';
    if (init.method==='GET' && url.pathname===path) {
      const name = url.searchParams.get('name');
      state.reads.push(name);
      return ok(state.dns.filter(r=>r.name===name));
    }
    if (init.method==='POST' && url.pathname===path+'/batch') {
      const body = JSON.parse(init.body);
      state.writes.push(body);
      if (state.reply) return ok(state.reply(body));
      return ok({...body,patches:body.patches?.map(r=>({...state.dns.find(x=>x.id===r.id),...r})),
        posts:body.posts?.map((r,i)=>({...r,id:id(i+5)}))});
    }
    throw new Error('Unexpected Cloudflare endpoint');
  });
  return state;
}

test('a re-added domain previews two replacements and one addition, with no writes until confirmation', async t=>{
  const state = mock(t);
  state.dns.pop();
  Object.assign(state.dns[0],{content:'"'+oldDkim+'"',comment:'mail',tags:['env:production']});
  state.dns[1].content = virginia;
  state.dns.push({name:domain,type:'MX',content:'route1.mx.cloudflare.net',id:id('c')});
  await assert.rejects(configureSendingDns(options),/冲突/);
  const plan = await prepare();
  assert.equal(by(plan,0).before,oldDkim);
  assert.equal(by(plan,0).after,dkim);
  assert.equal(by(plan,1).before,'10 '+virginia);
  assert.equal(by(plan,1).after,'10 '+tokyo);
  assert.deepEqual(records.map((_,i)=>by(plan,i).action),['replace','replace','keep','add']);
  assert.ok(!state.reads.includes(domain));
  assert.equal(plan.snapshot.zoneId,zone.id);
  const backup = plan.snapshot.records.find(r=>r.before?.id===id(1));
  assert.equal(backup.before.ttl,600);
  assert.equal(backup.before.comment,'mail');
  assert.deepEqual(backup.before.tags,['env:production']);
  assert.ok(!JSON.stringify(plan).includes(token));
  assert.deepEqual(state.writes,[]);
  // The backup and browser-facing rows are never trusted to generate a write.
  backup.before.id=id('c');
  by(plan,1).after='other';
  assert.deepEqual(await plan.apply(),{added:1,replaced:2,deleted:0});
  assert.deepEqual(state.writes,[{
    patches:[{id:id(1),content:'"'+dkim+'"'},{id:id(2),content:tokyo}],
    posts:[{name:'rsend.'+domain,type:'CNAME',content:'send.forge.rmta.net',ttl:300,proxied:false}]
  }]);
});

test('cleanup skips mismatched, missing and protected records and never adds or patches', async t=>{
  const state = mock(t);
  state.dns[0].content=oldDkim;
  state.dns[1].content=virginia;
  state.dns.pop();
  const plan = await prepare('cleanup');
  assert.deepEqual(records.map((_,i)=>by(plan,i).action),['skip','skip','delete','skip']);
  assert.equal(by(plan,2).after,'');
  assert.deepEqual(state.writes,[]);
  assert.deepEqual(await plan.apply(),{deleted:1,added:0,replaced:0});
  assert.deepEqual(state.writes,[{deletes:[{id:id(3)}]}]);
  state.dns[2].meta={read_only:true};
  const skip = await prepare('cleanup');
  assert.ok(skip.rows.every(r=>r.action==='skip' && r.reason));
  await skip.apply();
  assert.equal(state.writes.length,1);
});

test('exact matches handle quoted TXT and FQDN values, allow cleanup and make replacement a no-op',async t=>{
  const state = mock(t);
  state.dns[0].content='"p=AAA" "'+'A'.repeat(213)+'"';
  state.dns[1].content=tokyo.toUpperCase()+'.';
  const plan=await prepare();
  assert.ok(plan.rows.every(r=>r.action==='keep'));
  await plan.apply();
  assert.deepEqual(state.writes,[]);
  const cleanup=await prepare('cleanup');
  assert.ok(cleanup.rows.every(r=>r.action==='delete'));
  assert.equal((await cleanup.apply()).deleted,4);
  assert.deepEqual(state.writes[0].deletes.map(r=>r.id).sort(),[1,2,3,4].map(id));
});

test('unknown, mixed, managed, locked or ambiguous records prevent the entire repair and cannot be deleted',async t=>{
  const state = mock(t);
  const original = state.dns;
  for (const [index,modify] of [
    [0,{content:'unrelated-txt-verification'}], [0,{locked:true}], [0,{meta:{managed_by_apps:true}}],
    [0,{id:'malformed'}], [0,{ttl:0}], [1,{priority:5}], [1,{content:'mx.third-party.net'}],
    [1,{meta:{email_routing:true}}], [2,{content:'v=spf1 include:amazonses.com include:second.org ~all'}],
    [3,{type:'A',content:'192.0.2.1'}],[3,{proxied:true}],[3,{content:'unrelated.example.org'}],
    [0,{type:'CNAME'}],[2,{type:'NS'}]
  ]) {
    state.dns=structuredClone(original);
    Object.assign(state.dns[index],modify);
    if (index!==0) state.dns[0].content=oldDkim;
    const replace=await prepare();
    assert.equal(by(replace,index).action,'blocked');
    assert.ok(!JSON.stringify(replace).includes('unrelated'));
    await assert.rejects(replace.apply(),/未执行/);
    const cleanup=await prepare('cleanup');
    assert.equal(by(cleanup,index).action,'skip');
    assert.ok(!JSON.stringify(cleanup).includes('unrelated'));
  }
  state.dns=[...original,{...original[2],id:id('c'),content:'unrelated-txt-verification'}];
  assert.equal(by(await prepare(),2).action,'blocked');
  assert.equal(by(await prepare('cleanup'),2).action,'skip');
  assert.deepEqual(state.writes,[]);
});

test('snapshot is independent of result order, and changes with zone, record ID, TTL and desired DNS',async t=>{
  const state=mock(t);
  const original=(await prepare()).snapshot;
  state.dns.reverse();
  assert.deepEqual((await prepare('replace',{records:[...records].reverse()})).snapshot,original);
  state.zone={...zone,id:id('c')};
  assert.notDeepEqual((await prepare()).snapshot,original);
  state.zone=zone;
  state.dns[0].id=id('d');
  assert.notDeepEqual((await prepare()).snapshot,original);
  state.dns[0].id=id(4);
  state.dns[0].ttl=1;
  assert.notDeepEqual((await prepare()).snapshot,original);
  state.dns[0].ttl=600;
  const changed=records.map(r=>r.value===dkim?{...r,value:oldDkim}:r);
  assert.notDeepEqual((await prepare('cleanup',{records:changed})).snapshot,(await prepare('cleanup')).snapshot);
});

test('malformed requests and incomplete batch responses never appear successful',async t=>{
  const state=mock(t);
  await assert.rejects(prepare('reset'),/操作/);
  await assert.rejects(prepare('replace',{records:[records[0],records[0]]}),/重复/);
  await assert.rejects(prepare('cleanup',{records:[{...records[1],name:domain}]}),/仅支持/);
  await assert.rejects(prepare('cleanup',{accountId:id('e')}),/账户/);
  assert.deepEqual(state.reads,[]);
  state.reply=()=>({});
  await assert.rejects((await prepare('cleanup')).apply(),/不完整/);
  state.dns[0].content=oldDkim;
  state.reply=()=>({patches:[{id:id('e')}]});
  await assert.rejects((await prepare()).apply(),/不完整/);
  state.reply=()=>({patches:[state.dns[0]]});
  await assert.rejects((await prepare()).apply(),/不完整/);
  state.dns=[];
  state.reply=({posts})=>({posts:posts.map((r,i)=>({...r,id:id(i+1),content:'bad'}))});
  await assert.rejects((await prepare()).apply(),/不完整/);
});
