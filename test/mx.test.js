import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeSpf, migrateMx } from '../src/mx.js';

const domain='example.org',address='hi@'+domain;
const old='v=spf1 include:relay.example.net -all';
const cf='v=spf1 include:_spf.mx.cloudflare.net ~all';
const required=[{name:domain,type:'MX',content:'route1.mx.cloudflare.net.',priority:5},
  {name:domain,type:'TXT',content:cf}];

function fixture() {
  const state={
    rows:[{name:domain,type:'MX',content:'old.example.org',id:'a'.repeat(32),priority:0,ttl:300,comment:'old'},
      {name:domain,type:'TXT',content:old,id:'b'.repeat(32),ttl:1}],
    writes:[],enabled:false,sts:[],dkim:[],required:structuredClone(required)
  };
  const zone={
    list:async(_,q)=>q.name===domain?state.rows:q.name.startsWith('_mta-sts.')?state.sts:state.dkim,
    async request(path,method='GET',batch) {
      if (path==='/email/routing/dns') return state.required;
      if (path==='/email/routing') return {enabled:state.enabled,status:state.enabled?'ready':'unconfigured'};
      assert.equal(path,'/dns_records/batch');
      assert.equal(method,'POST');
      state.writes.push(batch);
      state.rows=state.rows.filter(r=>!batch.deletes?.some(d=>d.id===r.id));
      for(const patch of batch.patches||[]) Object.assign(state.rows.find(r=>r.id===patch.id),patch);
      for(const row of batch.posts||[]) state.rows.push({...row,id:'f'.repeat(32)});
    }
  };
  const storage={
    async put(key,value){state.saved=value;},
    async get(){return {text:async()=>state.saved};}
  };
  const args={storage,addresses:[address]};
  const preview=()=>migrateMx(zone,address,{...args,preview:true});
  const apply=async(activate=async()=>{throw new Error('simulated failure');},plan)=>migrateMx(zone,address,
    {...args,confirmation:{domain,fingerprint:(plan||await preview()).fingerprint}},activate);
  return {state,storage,apply,preview};
}

test('SPF keeps all existing mechanisms, avoids duplicate includes and blocks unsafe merges',()=>{
  assert.equal(mergeSpf(null),cf);
  assert.equal(mergeSpf(old),'v=spf1 include:relay.example.net include:_spf.mx.cloudflare.net -all');
  assert.equal(mergeSpf(cf),cf);
  for(const value of ['v=spf1 +all','v=spf1 redirect=example.com','v=spf1 -include:_spf.mx.cloudflare.net ~all',
      'v=spf1 '+('a '.repeat(10))+'~all']) assert.throws(()=>mergeSpf(value));
});

test('no migration on a locked MX, conflicting SPF or MTA-STS policy',async()=>{
  for(const mark of [
    s=>s.rows[0].meta={read_only:true},
    s=>s.rows.push({...s.rows[1],id:'c'.repeat(32)}),
    s=>s.sts.push({type:'TXT',content:'v=STSv1; id=123'})
  ]){
    const {state,preview}=fixture();
    mark(state);
    await assert.rejects(preview,/锁定|多条 SPF|MTA-STS/);
    assert.deepEqual(state.writes,[]);
  }
});

test('failed backup, verification mismatch or concurrent edit abort before deleting MX',async()=>{
  for(const replace of [
    f=>f.storage.put=async()=>{throw new Error();},
    f=>f.storage.get=async()=>({text:async()=>'bad'}),
    f=>f.storage.get=async()=>{f.state.rows[0].priority=90;return {text:async()=>f.state.saved};}
  ]){
    const f=fixture();
    replace(f);
    await assert.rejects(f.apply(),/备份/);
    assert.deepEqual(f.state.writes,[]);
  }
});

test('stale approvals expire, including when no record was changed',async t=>{
  const {state,apply,preview}=fixture();
  const plan=await preview();
  const now=Date.now();
  t.mock.method(Date,'now',()=>now+601000);
  await assert.rejects(apply(undefined,plan),/重新预览/);
  assert.equal(state.saved,undefined);
  assert.deepEqual(state.writes,[]);
});

test('backup is retained but no writes occur if routing, policy or provider targets change during backup',async()=>{
  const dkim={name:'cf._domainkey.'+domain,type:'TXT',content:'v=DKIM1; p=example'};
  for(const change of [
    s=>s.sts.push({type:'TXT',content:'v=STSv1; id=456'}),
    s=>s.dkim.push({...dkim,content:'v=DKIM1; p=other'}),
    s=>s.required[0].content='new.mx.cloudflare.net',
    s=>s.required[0].priority=99,
    s=>s.required[2].content='v=DKIM1; p=changed',
    s=>s.enabled=true
  ]){
    const {state,storage,apply}=fixture();
    state.required.push({...dkim});
    storage.get=async()=>{change(state);return {text:async()=>state.saved};};
    await assert.rejects(apply(),/MTA-STS|DKIM|备份后发生变化/);
    assert.equal(JSON.parse(state.saved).originals.mx[0].content,'old.example.org');
    assert.deepEqual(state.writes,[]);
  }
});

test('MX acceptance tolerates reordered hosts but checks priority by host and never undoes a live service',async()=>{
  for (const swapPriority of [false,true]) {
    const {state,apply}=fixture();
    state.required.push({...required[0],content:'route2.mx.cloudflare.net',priority:99});
    const result=apply(async()=>{
      state.enabled=true;
      state.rows.push(...state.required.filter(r=>r.type==='MX').reverse().map((r,i)=>({
        ...r,id:String(i+1).repeat(32),ttl:300,content:r.content.toUpperCase(),
        priority:swapPriority ? (i===0?5:99) : r.priority
      })));
      return {message:'ok'};
    });
    if (swapPriority) await assert.rejects(result,/不一致.*下载备份恢复/);
    else assert.match((await result).message,/已切换/);
    assert.equal(state.writes.length,1);
  }
});

test('restore original MX and SPF when activation definitely failed and no other change happened',async()=>{
  const {state,apply}=fixture();
  await assert.rejects(apply(),/已核实原 MX 和 SPF/);
  assert.equal(state.writes.length,2);
  assert.deepEqual(state.writes[1].posts,[{name:domain,type:'MX',content:'old.example.org',priority:0,ttl:300,comment:'old'}]);
  assert.equal(state.writes[1].patches[0].content,'"'+old+'"');
});

test('do not overwrite concurrent edits, an active service, or a partial cutover during recovery',async()=>{
  for(const conflict of [
    s=>s.enabled=true,
    s=>s.rows[0].content='v=spf1 include:other.example.net ~all',
    s=>s.rows.push({...required[0],id:'e'.repeat(32),ttl:1})
  ]){
    const {state,apply}=fixture();
    await assert.rejects(apply(async()=>{conflict(state);throw new Error();}),/下载备份恢复/);
    assert.equal(state.writes.length,1);
  }
});
