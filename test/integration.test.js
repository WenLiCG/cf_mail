import {test} from 'node:test';
import assert from 'node:assert/strict';
import {local} from '../scripts/local.js';
import production from '../dist/worker.js';
import {hostname} from '../scripts/host.js';
import {keyFor,provider,domainSecret} from '../src/common.js';

test('sender keys are isolated per domain',()=>{
  const env={RESEND_SOUTH__CN_EXAMPLE_COM:'mock', RESEND_KEYS:'{"example.com":"other"}',EMAIL:{}};
  assert.equal(domainSecret('south-cn.example.com'),'RESEND_SOUTH__CN_EXAMPLE_COM');
  assert.equal(keyFor(env,'info@south-cn.example.com'),'mock');
  assert.equal(keyFor(env,'info@example.com'),'other');
  assert.equal(provider(env,'info@south.cn.example.com'),'off');
  assert.equal(provider(env,'info@unconfigured.com'),'off');
});

test('anonymous and forged Access headers are denied',async()=>{
  for(const domain of [hostname,'other.example.com']) {
    const res=await production.fetch(new Request('https://'+domain+'/api/config',{headers:{'Cf-Access-Authenticated-User-Email':'admin@example.com','Cf-Access-Jwt-Assertion':'fake'}}),{ACCESS_AUD:'bad',ACCESS_ISSUER:'https://test.example.com'});
    assert.equal(res.status,403);
  }
});
test('D1, R2 and Worker routes with a local mail transport',async t=>{
  const {mf,id,calls}=await local();
  t.after(()=>mf.dispose());
  const origin='https://mail.example.com';
  const get=(path)=>mf.dispatchFetch(origin+'/api/'+path);
  const post=async(path,body,headers={})=>{
    const data=new Response(body instanceof FormData?body:JSON.stringify(body));
    return mf.dispatchFetch(origin+'/api/'+path,{method:'POST',
      headers:{Origin:origin,'X-Mail-Request':'1','content-type':data.headers.get('content-type'),...headers},body:await data.arrayBuffer()});
  };
  const item='messages/'+id;
  assert.match(await (await mf.dispatchFetch(origin+'/')).text(), /src="\/app.js" type="module"/);
  const module=await mf.dispatchFetch(origin+'/sending.js');
  assert.equal(module.status,200);
  assert.match(module.headers.get('Content-Type'), /javascript/);
  assert.match(await module.text(),/export async function waitForSending/);
  assert.equal((await get('config')).status,200);
  assert.equal((await post('mailboxes',{address:'x@test.com'},{Origin:'https://example.net'})).status,403);
  assert.equal((await post('mailboxes',{address:'bad@malformed'})).status,400);
  assert.equal((await post('mailboxes',{address:'new@test.com'})).status,200);
  assert.equal((await post('mailboxes',{address:'new@test.com'})).status,409);
  const {mailboxes}=await (await get('config')).json();
  assert.equal(mailboxes[1].secretName,'RESEND_TEST_COM');
  assert.equal(mailboxes[1].send,'off');
  assert.deepEqual(await (await get('dns?domain=test.com')).json(),{
    mx:false,dkim:false,spf:false,returnMx:false,rsend:false,
    sources:{mx:'missing',dkim:'missing',spf:'missing',returnMx:'missing',rsend:'missing'}
  });
  assert.equal((await get('dns?domain=unrelated.com')).status,400);
  assert.equal((await (await get('messages?q=Demo')).json()).unread,1);
  assert.equal((await (await get('messages?q=unrelated')).json()).items.length,0);
  assert.equal((await (await get('messages?address=new@test.com')).json()).items.length,0);
  const mail=await (await get(item)).json();
  assert.equal(mail.reply_to,'demo@example.org');
  assert.match(mail.text,/回复/);
  assert.equal(mail.files[0].name,'demo.txt');
  assert.equal((await (await get(item+'/0')).text()).trim(),'abc');
  const html=await get(item+'/html');
  assert.match(html.headers.get('Content-Security-Policy'),/sandbox/);
  const markup=await html.text();
  assert.match(markup,/正文/);
  assert.doesNotMatch(markup,/script|alert|href|refresh/);
  assert.equal((await post(item,{unread:0})).status,200);
  assert.equal((await post(item,{trashed:1})).status,200);
  assert.equal((await (await get('messages?folder=trash')).json()).items[0].id,id);
  assert.equal((await post(item,{trashed:0})).status,200);
  assert.equal((await (await get('messages')).json()).unread,0);
  const sendId=crypto.randomUUID();
  const form=new FormData();
  for(const [k,v] of Object.entries({id:sendId,from:'hello@example.com',to:'demo@example.org',text:'回复',subject:'Re: Test',replyId:id})) form.set(k,v);
  form.append('files',new Blob(['abc']),'test.txt');
  let response=await post('send',form);
  assert.equal(response.status,200,await response.text());
  assert.equal(calls[0].data.attachments[0].content,'YWJj');
  assert.equal(calls[0].data.headers['In-Reply-To'],'<original@example.org>');
  assert.equal(calls[0].key,'mail/'+sendId);
  assert.equal((await post('send',form)).status,200);
  assert.equal(calls.length,1);
  assert.equal(await (await get('messages/'+sendId+'/0')).text(),'abc');
  form.set('subject','changed');
  assert.equal((await post('send',form)).status,409);
  for(const [subject,code,status] of [['unknown',502,'unknown'],['rejected',422,'failed']]) {
    form.set('subject',subject);
    form.set('id',crypto.randomUUID());
    assert.equal((await post('send',form)).status,code);
    assert.equal((await (await get('messages/'+form.get('id'))).json()).status,status);
    if(status==='unknown') assert.equal((await post('send',form)).status,409);
  }
  form.set('from','evil@example.com');
  assert.equal((await post('send',form)).status,403);
});
