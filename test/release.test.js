import {test} from 'node:test';
import assert from 'node:assert/strict';
import {updateWorker} from '../scripts/update.js';

test('updates only the named host and keeps existing secrets',async()=>{
  const bindings=[
    {name:'ACCESS_AUD',type:'plain_text'},{name:'ACCESS_ISSUER',type:'plain_text'},
    {name:'DB',type:'d1',id:'demo'},{name:'STORAGE',type:'r2_bucket'},
    ...['OWNERS','FORWARDS','RESEND_KEYS','RESEND_SECOND_EXAMPLE','MAIL_SETUP'].map(name=>({type:'secret_text',name}))
  ];
  let updates=0, service='other';
  const fake=async({path,method,query,body})=>{
    if (path.endsWith('/settings')) return {result:{bindings}};
    if (path.endsWith('/domains')) return {result:[{hostname:query.hostname,service}]};
    if (path.endsWith('/deployments')) return {result:{deployments:[{versions:['one']}]}};
    assert.equal(method,'PUT');
    assert.equal(path,'/accounts/demo/workers/scripts/g60-mail');
    const meta=JSON.parse(await body.get('metadata').text());
    assert.deepEqual(meta.keep_bindings,['secret_text']);
    assert.ok(meta.bindings.every(b=>b.type!=='secret_text'));
    assert.equal(await body.get('worker.js').text(),'compiled');
    updates++;
    return {result:{handlers:['fetch','email']}};
  };
  await assert.rejects(updateWorker(fake,'demo','compiled'),/Unexpected worker/);
  service='g60-mail';
  assert.deepEqual((await updateWorker(fake,'demo','compiled')).versions,['one']);
  bindings.splice(4,1);
  await assert.rejects(updateWorker(fake,'demo','compiled'),/Missing bindings/);
  assert.equal(updates,1);
});
