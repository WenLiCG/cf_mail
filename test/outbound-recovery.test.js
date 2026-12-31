import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handle } from '../src/mailbox.js';

const origin = 'https://mail.example.com';
const from = 'admin@example.com';
const to = ['one@example.net', 'two@example.net'];
const schema = readFileSync(new URL('../schema.sql', import.meta.url),'utf8');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(schema);
  db.prepare('INSERT INTO mailboxes VALUES (?,1)').run(from);
  const id = crypto.randomUUID();
  const state = { calls:0, writes:0, tasks:[] };
  let raw;
  const env = {
    DB: {
      prepare(sql) {
        const stmt = db.prepare(sql);
        return {bind:(...args)=>({
          first:()=>stmt.get(...args),
          all:()=>({results:stmt.all(...args)}),
          run:async()=>{
            if (state.failUpdate && sql.startsWith('UPDATE messages')) throw Error('offline');
            return {meta:stmt.run(...args)};
          }
        })};
      },
      batch:async statements=>statements.map(s=>s.all())
    },
    STORAGE:{
      async head(key) { return key==='sent/'+id && raw ? {key} : null; },
      async put(key,body) {
        if (state.failPut) throw Error('offline');
        state.writes++;
        raw = body;
      },
      async get(key) {
        if (state.failGet) throw Error('offline');
        return key==='sent/'+id && raw ? {json:()=>JSON.parse(raw)} : null;
      }
    },
    EMAIL:{async send() {
      state.calls++;
      if (state.error) throw state.error;
      return state.result || {messageId:'<test@example.com>'};
    }},
    CF_MAIL_DOMAINS:'["example.com"]',VERIFIED:JSON.stringify(to)
  };
  function api(path,body) {
    const init = body ? {method:'POST', headers:{Origin:origin,'X-Mail-Request':'1'},
      body:body instanceof FormData ? body : JSON.stringify(body)} : {};
    return handle(new Request(origin+'/api/'+path,init),env,from,{waitUntil:p=>state.tasks.push(p)});
  }
  const send = ()=>{
    const form = new FormData();
    for (const [name,value] of Object.entries({id,from,to:to.join(','),subject:'Example',text:'Body'}))
      form.set(name,value);
    return api('send',form);
  };
  const detail = async()=> (await api('messages/'+id)).json();
  const confirm = ()=>api('messages/'+id,{confirmedSent:true});
  return {state,db,id,api,send,detail,confirm};
}

test('a lost result expires into review, never resends, and can be confirmed once',async t=>{
  const {state,db,id,api,send,detail,confirm} = fixture(t);
  state.failUpdate = true;
  await assert.rejects(send(),{status:502});
  state.failUpdate = false;
  assert.equal(state.tasks.length,1);
  await Promise.all(state.tasks);
  assert.equal((await detail()).status,'pending');
  await assert.rejects(confirm(),{status:409});
  db.prepare('UPDATE messages SET created_at=? WHERE id=?').run(Date.now()-301000,id);
  assert.equal((await detail()).status,'unknown');
  const list = await (await api('messages?folder=sent')).json();
  assert.equal(list.items[0].status,'unknown');
  await assert.rejects(send(),{status:409});
  await api('messages/'+id,{trashed:1});
  await assert.rejects(confirm(),{status:409});
  await api('messages/'+id,{trashed:0});
  assert.equal((await confirm()).status,200);
  assert.equal((await detail()).status,'sent');
  await assert.rejects(confirm(),{status:409});
  await send();
  assert.equal(state.calls,1);
});

test('a failed archive still has a usable metadata view and can be moved and restored',async t=>{
  const {state,id,api,send,detail,confirm} = fixture(t);
  state.failPut = true;
  await assert.rejects(send(),{status:502});
  const row = await detail();
  assert.equal(row.status,'failed');
  assert.equal(row.contentUnavailable,true);
  assert.equal(row.subject,'Example');
  assert.deepEqual(row.files,[]);
  assert.equal(state.calls,0);
  await assert.rejects(api('messages/'+id+'/0'),{status:503});
  await assert.rejects(confirm());
  await api('messages/'+id,{trashed:1});
  assert.equal((await detail()).trashed,1);
  await api('messages/'+id,{trashed:0});
  state.failPut = false;
  await send();
  state.failGet = true;
  assert.equal((await detail()).contentUnavailable,true);
  state.failGet = false;
  assert.equal((await detail()).text,'Body');
  assert.equal(state.calls,1);
});

test('partial rejection cannot trigger a duplicate to all addresses',async t=>{
  const {state,send,detail,confirm} = fixture(t);
  state.result = {permanentBounces:[to[0]]};
  await assert.rejects(send(),{status:502});
  assert.equal((await detail()).status,'unknown');
  await assert.rejects(send(),{status:409});
  await confirm();
  assert.equal(state.calls,1);
});

test('definitive provider rejection is retryable with a fresh attempt timestamp',async t=>{
  const {state,send,detail,db} = fixture(t);
  state.error = Object.assign(Error('private provider message'),{code:'E_RECIPIENT_SUPPRESSED'});
  await assert.rejects(send(),{status:422});
  assert.equal((await detail()).status,'failed');
  db.exec('UPDATE messages SET created_at=1');
  state.error = null;
  await send();
  assert.ok((await detail()).created_at>1);
  assert.equal(state.calls,2);
});
