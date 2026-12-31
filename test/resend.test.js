import test from 'node:test';
import assert from 'node:assert/strict';
import { MailError } from '../src/common.js';
import { setupResend } from '../src/resend.js';

const domain = 'example.com', token = 're_mock_admin', key = { id: 'key-a', token: 're_test_only' };
const records = [
  { record: 'DKIM', name: 'resend._domainkey', type: 'TXT', value: 'p=abc' },
  { record: 'SPF', name: 'send', type: 'MX', value: 'feedback-smtp.ap-northeast-1.amazonses.com', priority: 10 }
];
const info = {
  id: 'dom-a', name: domain, status: 'verified', records,
  capabilities: { sending: 'enabled', receiving: 'disabled' }
};
const page = (...data) => ({ data, has_more: false });
const options = { domain, token, saveKey: async () => {} };

function mockApi(t, ...results) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { pathname, search, origin } = new URL(url);
    calls.push({ url: init.method + ' ' + pathname + search, body: init.body && JSON.parse(init.body),
      origin, auth: init.headers.Authorization, redirect: init.redirect, signal: init.signal });
    const next = results.shift();
    if (next instanceof Error) throw next;
    return next instanceof Response ? next : Response.json(next);
  });
  t.after(() => {
    assert.equal(results.length, 0);
    for (const call of calls) {
      assert.equal(call.origin, 'https://api.resend.com');
      assert.equal(call.auth, 'Bearer ' + token);
      assert.equal(call.redirect, 'manual');
      assert.ok(call.signal instanceof AbortSignal);
    }
  });
  return calls;
}

const safeError = message => error => {
  assert.ok(error instanceof MailError);
  assert.match(error.message, message);
  for (const secret of [token, key.token, 'private-error']) assert.ok(!error.message.includes(secret));
  return true;
};

test('create sending-only Tokyo domain, verify, then provision one scoped sending key', async t => {
  const extra = [{ record: 'Receiving', name: '@', type: 'MX' }, { record: 'Tracking', name: 'links' }];
  const calls = mockApi(t, page({ id: 'other', name: 'sub.' + domain }),
    { ...info, status: 'not_started', records: records.concat(extra) }, { id: info.id }, info, page(), key);
  const saved = [], dns = [];
  const result = await setupResend({ ...options, applyDns: async r => dns.push(r), saveKey: async k => saved.push(k) });
  assert.equal(result.verified, true);
  assert.ok(!JSON.stringify(result).includes(key.token));
  assert.deepEqual(saved, [key.token]);
  assert.deepEqual(dns, [records]);
  assert.deepEqual(calls.map(c => c.url), [
    'GET /domains?limit=100', 'POST /domains', 'POST /domains/dom-a/verify',
    'GET /domains/dom-a', 'GET /api-keys?limit=100', 'POST /api-keys'
  ]);
  assert.deepEqual(calls[1].body, { name: domain, region: 'ap-northeast-1', capabilities: info.capabilities });
  assert.deepEqual(calls.at(-1).body, { name: 'g60-mail-example.com', permission: 'sending_access', domain_id: info.id });
});

test('paginated exact match reuses existing key and skips DNS, verification and writes', async t => {
  const calls = mockApi(t, { has_more: true, data: [{ name: 'other.net', id: 'last' }] }, page(info), info);
  const applyDns = t.mock.fn(), saveKey = t.mock.fn();
  assert.ok((await setupResend({ ...options, domain: domain.toUpperCase(), hasKey: true, applyDns, saveKey })).verified);
  assert.equal(applyDns.mock.callCount() + saveKey.mock.callCount(), 0);
  assert.deepEqual(calls.map(c => c.url), ['GET /domains?limit=100', 'GET /domains?limit=100&after=last', 'GET /domains/dom-a']);
});

test('explicit DNS setup rechecks verified domains without re-verifying or issuing a duplicate key', async t => {
  const calls = mockApi(t, page(info), info, page(info), info);
  const applyDns = t.mock.fn(), saveKey = t.mock.fn();
  const input = { ...options, writeDns:true, hasKey:true, applyDns, saveKey };
  assert.ok((await setupResend(input)).verified);
  assert.equal(applyDns.mock.callCount(),1);
  assert.deepEqual(applyDns.mock.calls[0].arguments,[records]);
  await assert.rejects(setupResend({...input,applyDns:async()=>{throw new MailError('冲突',409);}}), /冲突/);
  assert.equal(saveKey.mock.callCount(),0);
  assert.ok(calls.every(c=>c.url.startsWith('GET ')));
});

test('pending verification returns manual DNS instructions without another verify or a key', async t => {
  const pending = { ...info, status: 'pending' };
  const calls = mockApi(t, page(info), pending, pending);
  const result = await setupResend(options);
  assert.equal(result.verified, false);
  assert.equal(result.resumeId,undefined);
  assert.match(result.message, /DKIM.*SPF.*重试/);
  assert.ok(calls.every(c => c.url.startsWith('GET ')));
});

test('managed pending verification continues by original ID only and provisions one key', async t => {
  const queued = { ...info, status:'not_started' };
  const calls = mockApi(t, page(info), queued, {id:info.id}, queued,
    {...info,status:'pending'}, {...info,status:'temporary_failure'}, info, page(), key, info);
  const saved = [], applyDns = t.mock.fn();
  const managed = {...options,canResume:true,saveKey:async k=>saved.push(k)};
  const first = await setupResend({...managed,applyDns});
  assert.equal(first.verified,false);
  assert.equal(first.resumeId,info.id);
  const resume = {...managed,resumeId:first.resumeId};
  for(let i=0;i<2;i++) {
    const check = await setupResend(resume);
    assert.equal(check.verified,false);
    assert.equal(check.resumeId,info.id);
    assert.deepEqual(saved,[]);
  }
  const success = await setupResend(resume);
  assert.equal(success.verified,true);
  assert.equal(success.resumeId,undefined);
  assert.ok((await setupResend({...resume,hasKey:true})).verified);
  assert.equal(applyDns.mock.callCount(),1);
  assert.deepEqual(saved,[key.token]);
  assert.deepEqual(calls.slice(4).map(c=>c.url),[
    'GET /domains/dom-a','GET /domains/dom-a','GET /domains/dom-a',
    'GET /api-keys?limit=100','POST /api-keys','GET /domains/dom-a'
  ]);
  assert.equal(calls.at(-2).body.domain_id,info.id);
});

test('permanent or partial failures end the wait without creating keys or retriggering verification',async t=>{
  const states=['failed','partially_verified','partially_failed'];
  const calls=mockApi(t,...states.map(status=>({...info,status})));
  for(const status of states) {
    const result=await setupResend({...options,canResume:true,resumeId:info.id});
    assert.equal(result.verified,false,status);
    assert.equal(result.resumeId,undefined,status);
  }
  assert.deepEqual(calls.map(c=>c.url),states.map(()=>'GET /domains/dom-a'));
});

test('resuming refuses deleted, swapped or disabled domains and never follows a replacement',async t=>{
  const calls=mockApi(t, Response.json({message:token},{status:404}),
    {...info,id:'dom-b'}, {...info,name:'other.example'}, {...info,capabilities:{sending:'disabled'}});
  for(const message of [/已不存在/,/返回异常/,/返回异常/,/Sending/]) {
    await assert.rejects(setupResend({...options,canResume:true,resumeId:info.id}),safeError(message));
  }
  assert.deepEqual(calls.map(c=>c.url),Array(4).fill('GET /domains/dom-a'));
});

test('a previous key with the same name blocks minting even on the second page', async t => {
  const calls = mockApi(t, page(info), info, { has_more: true, data: [{ id: 'first', name: 'other' }] },
    page({ id: 'old', name: 'g60-mail-example.com' }));
  await assert.rejects(setupResend(options), safeError(/已存在/));
  assert.equal(calls.at(-1).url, 'GET /api-keys?limit=100&after=first');
});

test('a re-added domain gets a fresh domain-ID-scoped key without revoking the old named key', async t => {
  const calls = mockApi(t, page(info), info, page({id:'orphan',name:'g60-mail-example.com'}), key);
  const saved = [];
  const result = await setupResend({...options,reissued:true,saveKey:async k=>saved.push(k)});
  assert.equal(result.verified,true);
  assert.deepEqual(saved,[key.token]);
  assert.deepEqual(calls.at(-1).body,{name:'g60-mail-dom-a',permission:'sending_access',domain_id:info.id});
  assert.ok(!calls.some(call=>call.url.startsWith('DELETE ')));
});

test('a failed save revokes only the newly created key', async t => {
  const calls = mockApi(t, page(info), info, page({ id: 'old', name: 'other' }), key, { id: key.id, deleted: true });
  const saveKey = async k => { throw new Error('private-error' + k); };
  await assert.rejects(setupResend({ ...options, saveKey }), safeError(/已撤销/));
  assert.equal(calls.at(-1).url, 'DELETE /api-keys/key-a');
});

test('concurrent save rejection and failed cleanup give manual revocation instructions', async t => {
  const calls = mockApi(t, page(info), info, page(), key, new Error('private-error'));
  await assert.rejects(setupResend({ ...options, saveKey: async () => false }), safeError(/未确认.*g60-mail-example.com/));
  assert.equal(calls.length, 5);
});

test('an existing key ID in an invalid creation response is never revoked', async t => {
  const calls = mockApi(t, page(info), info, page({ id: key.id, name: 'old' }), { id: key.id });
  await assert.rejects(setupResend(options), safeError(/返回异常/));
  assert.equal(calls.at(-1).url, 'POST /api-keys');
});

test('a partial verification does not issue a key or overwrite receiving configuration', async t => {
  const partial = { ...info, status: 'partially_verified', capabilities: { sending: 'enabled', receiving: 'enabled' } };
  const calls = mockApi(t, page(info), partial, partial);
  const saveKey = t.mock.fn();
  const result = await setupResend({ ...options, saveKey });
  assert.equal(result.verified, false);
  assert.match(result.message, /保留 Cloudflare 的根域收信 MX/);
  assert.equal(saveKey.mock.callCount(), 0);
  assert.ok(calls.every(c => c.url.startsWith('GET ')));
});

test('malformed key response cannot save or delete an echoed administrator key', async t => {
  const calls = mockApi(t, page(info), info, page(), { id: key.id, token });
  const saveKey = t.mock.fn();
  await assert.rejects(setupResend({ ...options, saveKey }), safeError(/异常/));
  assert.equal(saveKey.mock.callCount(), 0);
  assert.equal(calls.at(-1).url, 'POST /api-keys');
});

test('a failed DNS write stops verification and hides internal errors', async t => {
  const calls = mockApi(t, page(info), { ...info, status: 'failed' });
  const applyDns = async () => { throw new Error('private-error'); };
  await assert.rejects(setupResend({ ...options, applyDns }), safeError(/Cloudflare/));
  assert.equal(calls.length, 2);
});

for (const [name, results, pattern] of [
  ['sending-only permission', [Response.json({ message: token }, { status: 401 })], /Full access/],
  ['plan limit', [page(), Response.json({ message: 'domain limit private-error' }, { status: 403 })], /套餐/],
  ['rate limit', [Response.json({ message: token }, { status: 429 })], /稍后/],
  ['network failure on creation', [page(), new Error(token)], /核对/],
  ['invalid success', [{ data: 'private-error' }], /异常/],
  ['mismatched domain', [page(info), { ...info, name: 'other.com' }], /异常/],
  ['disabled sending', [page(info), { ...info, capabilities: { sending: 'disabled' } }], /Sending/],
  ['no sending after verification', [page(info), { ...info, status: 'pending' }, { ...info, capabilities: {} }], /Sending/]
]) {
  test(name + ' stops without retries or exposing provider errors', async t => {
    const count = results.length;
    const calls = mockApi(t, ...results);
    await assert.rejects(setupResend(options), safeError(pattern));
    assert.equal(calls.length, count);
  });
}
