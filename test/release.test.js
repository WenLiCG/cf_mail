import {test} from 'node:test';
import assert from 'node:assert/strict';
import {updateWorker} from '../scripts/update.js';

test('updates only the named host and keeps existing secrets',async()=>{
  const bindings=[
    {name:'ACCESS_AUD',type:'plain_text',text:'app'},{name:'ACCESS_ISSUER',type:'plain_text',text:'issuer'},
    {name:'DB',type:'d1',id:'demo',database_id:'demo'},{name:'STORAGE',type:'r2_bucket',bucket_name:'mail'},
    ...['OWNERS','FORWARDS','RESEND_KEYS','RESEND_SECOND_EXAMPLE','MAIL_SETUP'].map(name=>({type:'secret_text',name}))
  ];
  let updates=0, service='other', uploaded=false, change=()=>{};
  const observability={enabled:true,head_sampling_rate:0.5};
  const fake=async({path,method,query,body})=>{
    const state={bindings:structuredClone(bindings),handlers:['fetch','email'],etag:'new',percentage:100};
    if (uploaded) change(state);
    if (path.endsWith('/settings')) return {result:{bindings:state.bindings,observability}};
    if (path.endsWith('/domains')) return {result:[{hostname:query.hostname,service}]};
    if (path.endsWith('/deployments')) return {result:{deployments:[{versions:[
      {version_id:uploaded?'new':'old',percentage:state.percentage}]}]}};
    if (path.endsWith('/versions/new')) return {result:{id:'new',resources:{script:state}}};
    assert.equal(method,'PUT');
    assert.equal(path,'/accounts/demo/workers/scripts/g60-mail');
    const meta=JSON.parse(await body.get('metadata').text());
    assert.deepEqual(meta.keep_bindings,['secret_text']);
    assert.deepEqual(meta.observability,observability);
    assert.equal(meta.bindings.find(b=>b.name==='DB').id,'demo');
    assert.ok(meta.bindings.every(b=>b.type!=='secret_text'));
    assert.equal(await body.get('worker.js').text(),'compiled');
    updates++;
    uploaded=true;
    return {result:{handlers:['fetch','email'],etag:'new'}};
  };
  await assert.rejects(updateWorker(fake,'demo','compiled'),/Unexpected worker/);
  service='g60-mail';
  assert.deepEqual((await updateWorker(fake,'demo','compiled')).versions,[{version_id:'new',percentage:100}]);
  for (const mutate of [
    s=>s.bindings[2].id='wrong',s=>s.bindings[3].bucket_name='different',
    s=>s.bindings[0].text='changed',s=>s.handlers=['fetch'],s=>s.etag='stale',s=>s.percentage=50
  ]) {
    change=mutate;
    uploaded=false;
    await assert.rejects(updateWorker(fake,'demo','compiled'),/binding verification|Active version|100%/);
  }
  uploaded=false;
  bindings[2].database_id='different';
  await assert.rejects(updateWorker(fake,'demo','compiled'),/Incomplete binding/);
  bindings[2].database_id='demo';
  bindings.splice(4,1);
  await assert.rejects(updateWorker(fake,'demo','compiled'),/Missing bindings/);
  assert.equal(updates,7);
});
