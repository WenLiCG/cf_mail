import test from 'node:test';
import assert from 'node:assert/strict';
import { assertZone, configureRouting, configureSendingDns } from '../src/cloudflare.js';
import { MailError } from '../src/common.js';

const domain = 'example.org';
const address = 'inbox@' + domain;
const auth = {token:'fake_test_token', accountId:'a'.repeat(32)};
const zone = {name:domain, id:'b'.repeat(32), account:{id:auth.accountId}, status:'active'};
const settings = {enabled:true, status:'ready'};
const disabled = {enabled:false, status:'unconfigured'};
const actions = [{type:'worker', value:['g60-mail']}];
const forward = [{type:'forward', value:['archive@example.net']}];
const drop = {enabled:true, matchers:[{type:'all'}], actions:[{type:'drop'}]};
const exact = {enabled:true, matchers:[{type:'literal', field:'to', value:address}], actions};
const records = [
  {name:'resend._domainkey', type:'TXT', value:'p=ABCDEFGHIJKLMNOPQRSTUVWXYZ'},
  {name:'send.' + domain + '.', type:'MX', value:'feedback-smtp.us-east-1.amazonses.com', priority:10},
  {name:'send', type:'TXT', value:'"v=spf1 include:amazonses.com ~all"'},
  {name:'rsend', type:'CNAME', value:'send.forge.rmta.net'}
];
const configure = (mode, options) => configureRouting({...auth, address, mode, ...options});
const sending = overrides => configureSendingDns({...auth, domain, records, ...overrides});
const root = '/client/v4/zones/' + zone.id;
const route = '/email/routing';
const rules = route + '/rules';
const fallback = rules + '/catch_all';

function mock(t, options = {}) {
  const calls = [], writes = [];
  const state = {zone, settings, pages:[[]], catchAll:drop, dns:[], calls, writes, ...options};
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    const path = url.pathname.replace(root, '');
    const query = url.searchParams;
    const method = init.method;
    const body = init.body && JSON.parse(init.body);
    calls.push({url, init});
    if (method !== 'GET') writes.push({method, path, body});
    if (state.fail) return state.fail();
    const ok = (result, result_info) => Response.json({success:true, result, result_info});
    if (path === '/client/v4/zones') return ok([state.zone]);
    if (method === 'GET') {
      if (path === route) return ok(state.settings);
      if (path === rules) {
        const page = Number(query.get('page'));
        return ok(state.pages[page-1], {page, total_pages:state.pages.length});
      }
      if (path === fallback) return ok(state.catchAll);
      if (path === '/dns_records') return ok(state.dns.filter(row => row.name === query.get('name')));
    }
    if (method === 'POST' && path === route + '/dns') {
      if (!state.pending) state.settings = settings;
      if (state.afterActivation) state.catchAll = state.afterActivation;
      return ok([]);
    }
    if (method === 'POST' && path === rules) state.pages[0].push(body);
    if (method === 'PUT' && path === fallback) state.catchAll = body;
    if (method === 'POST' && path === '/dns_records/batch') {
      state.dns.push(...body.posts);
      state.afterWrite?.(state.dns);
    }
    return ok(state.badSave ? {} : body);
  });
  t.after(() => {
    for (const {url,init} of calls) {
      assert.equal(url.origin, 'https://api.cloudflare.com');
      assert.equal(url.href.includes(auth.token), false);
      assert.equal(init.headers.Authorization, 'Bearer ' + auth.token);
      assert.equal(init.redirect, 'manual');
      assert.ok(init.signal instanceof AbortSignal);
    }
  });
  return state;
}

test('zone preflight only accepts exact active domains assigned to the current account', async t => {
  const cf = mock(t);
  await assertZone({...auth, domain:domain.toUpperCase()});
  await assert.rejects(assertZone({...auth, domain:'sub.' + domain}), /父域/);
  cf.zone = {...zone, account:{id:'d'.repeat(32)}};
  await assert.rejects(assertZone({...auth, domain}), /账户/);
  assert.equal(cf.calls.length, 3);
  assert.ok(cf.calls.every(call => call.url.pathname === '/client/v4/zones'));
  assert.deepEqual(cf.writes, []);
});

test('check only reads, covers every page and only accepts this account and zone', async t => {
  const cf = mock(t, {pages:[[{...exact, matchers:[{...exact.matchers[0], value:'other@example.org'}]}],[exact]]});
  assert.equal((await configure('check')).routing, 'exact');
  const search = cf.calls[0].url.searchParams;
  assert.equal(search.get('name'), domain);
  assert.equal(search.get('account.id'), auth.accountId);
  cf.pages = [[]];
  assert.equal((await configure('check', {enableRouting:true, replaceDrop:true})).routing, 'unknown');
  cf.catchAll = {...drop, actions};
  assert.equal((await configure('check')).routing, 'catch_all');
  cf.settings = disabled;
  assert.equal((await configure('check', {enableRouting:true})).routing, 'unknown');
  for (const bad of [{name:'parent.org'},{account:{id:'c'.repeat(32)}},{status:'pending'}]) {
    cf.zone = {...zone, ...bad};
    await assert.rejects(configure('exact'), /账户/);
    await assert.rejects(sending(), /账户/);
  }
  assert.deepEqual(cf.writes, []);
});

test('unlocked routing can remain active while incorrect DNS is left for manual repair', async t => {
  const cf = mock(t, {settings:{enabled:true, status:'unlocked'}, pages:[[exact]]});
  const result = await configure('exact');
  assert.equal(result.routing, 'exact');
  assert.match(result.message, /已解锁/);
  for (const status of ['misconfigured','misconfigured/locked','unknown']) {
    cf.settings = {enabled:true, status};
    await assert.rejects(configure('exact', {enableRouting:true}), /修复/);
  }
  assert.deepEqual(cf.writes, []);
});

test('exact creation is idempotent and does not alter the fallback or other addresses', async t => {
  const cf = mock(t);
  assert.equal((await configure('exact', {address:address.toUpperCase()})).routing, 'exact');
  assert.equal((await configure('exact')).routing, 'exact');
  assert.deepEqual(cf.writes, [{method:'POST', path:rules, body:{...exact, name:'G60 Mail'}}]);
  assert.deepEqual(cf.catchAll, drop);
});

test('disabled and competing addresses are reserved, including on the second page', async t => {
  const cf = mock(t);
  for (const bad of [{enabled:false}, {actions:forward}, {actions:[...actions, ...forward]}]) {
    cf.pages = [[drop],[{...exact, ...bad}]];
    for (const mode of ['exact','catch_all']) await assert.rejects(configure(mode, {replaceDrop:true}), /其他规则/);
    assert.equal((await configure('check')).routing, 'unknown');
  }
  cf.pages = [[]];
  cf.catchAll = {...drop, actions:forward};
  await assert.rejects(configure('exact'), /兜底/);
  for (const bad of [{actions:forward}, {enabled:false, actions:forward}, {source:'wrangler'}]) {
    cf.catchAll = {...drop, ...bad};
    await assert.rejects(configure('catch_all', {replaceDrop:true}), /兜底/);
  }
  assert.deepEqual(cf.writes, []);
});

test('catch-all requires explicit consent, leaves exact rules intact, then allows reuse', async t => {
  const cf = mock(t, {pages:[[exact]]});
  await assert.rejects(configure('catch_all', {replaceDrop:'true'}), /确认/);
  assert.equal((await configure('catch_all', {replaceDrop:true})).routing, 'catch_all');
  assert.equal((await configure('catch_all', {replaceDrop:true})).routing, 'catch_all');
  assert.deepEqual(cf.pages, [[exact]]);
  assert.equal((await configure('exact', {address:'new@example.org'})).routing, 'catch_all');
  assert.deepEqual(cf.writes, [{method:'PUT', path:fallback, body:{...drop, name:'G60 Mail', actions}}]);
});

test('activate only after explicit opt-in and root MX/SPF checks, via DNS endpoint', async t => {
  const cf = mock(t, {settings:disabled});
  await assert.rejects(configure('exact', {enableRouting:'true'}), /启用/);
  for (const row of [{type:'MX',content:'mx.example.net.'},{type:'TXT',content:'"v=spf1 include:old.example.net ~all"'}]) {
    cf.dns = [{name:domain, ...row}];
    await assert.rejects(configure('exact', {enableRouting:true}), /MX|SPF/);
  }
  assert.deepEqual(cf.writes, []);
  cf.dns = [
    {name:domain, type:'TXT', content:'"v=spf1 include:_spf.mx.cloudflare.net ~all"'},
    {name:domain, type:'MX', content:'route1.mx.cloudflare.net.'},
    {name:domain, type:'MX', content:'amir.mx.cloudflare.net.'}
  ];
  assert.equal((await configure('exact', {enableRouting:true})).routing, 'exact');
  assert.deepEqual(cf.writes.map(row => row.path), [route + '/dns', rules]);
});

test('no rule write while DNS remains pending and no false confirmation on a failed save', async t => {
  const cf = mock(t, {settings:disabled, pending:true});
  await assert.rejects(configure('exact', {enableRouting:true}), /等待/);
  assert.equal(cf.writes.length, 1);
  cf.settings = settings;
  cf.badSave = true;
  await assert.rejects(configure('exact'), /不完整/);
});

test('activation rechecks the actual fallback before making changes', async t => {
  const cf = mock(t, {settings:disabled, afterActivation:{...drop, actions:forward}});
  await assert.rejects(configure('catch_all', {enableRouting:true, replaceDrop:true}), /兜底/);
  assert.deepEqual(cf.writes.map(row => row.path), [route + '/dns']);
});

test('sending records are normalized and added in a single create-only batch, rerun is safe', async t => {
  const cf = mock(t, {dns:[{name:'resend._domainkey.' + domain, type:'TXT', content:'"p=ABCDEFGHI" "JKLMNOPQRSTUVWXYZ"'}]});
  assert.match((await sending()).message, /3 条/);
  const [{method,path,body}] = cf.writes;
  assert.equal(path, '/dns_records/batch');
  assert.equal(method, 'POST');
  assert.deepEqual(Object.keys(body), ['posts']);
  assert.deepEqual(body.posts.map(r => [r.name, r.type, r.content, r.proxied]), [
    ['send.example.org','MX',records[1].value,false],
    ['send.example.org','TXT','"v=spf1 include:amazonses.com ~all"',false],
    ['rsend.example.org','CNAME',records[3].value,false]
  ]);
  assert.equal(body.posts[0].priority, 10);
  assert.match((await sending()).message, /无需修改/);
  assert.equal(cf.writes.length, 1);
});

test('sending preflight refuses any conflict, even on the last record', async t => {
  const cf = mock(t);
  for (const bad of [
    {name:'rsend', type:'CNAME', content:'other.net'},
    {name:'rsend', type:'CNAME', content:records[3].value, proxied:true},
    {name:'rsend', type:'A', content:'192.0.2.1'},
    {name:'send', type:'MX', content:records[1].value, priority:5},
    {name:'send', type:'TXT', content:'"v=spf1 -all"'},
    {name:'send', type:'NS', content:'ns.example.net'},
    {name:'resend._domainkey', type:'TXT', content:'p=old'}
  ]) {
    cf.dns = [{...bad, name:bad.name + '.' + domain}];
    await assert.rejects(sending(), /冲突/);
  }
  assert.deepEqual(cf.writes, []);
});

test('a successful batch response cannot hide a missing or altered record on readback',async t=>{
  const cf=mock(t);
  for (const change of [
    rows=>rows.pop(),
    rows=>rows.find(r=>r.type==='MX').priority=1,
    rows=>rows.push({...rows[0]})
  ]) {
    cf.dns=[];
    cf.afterWrite=change;
    await assert.rejects(sending(),/信息不完整|冲突/);
  }
  assert.equal(cf.writes.length,3);
});

test('arbitrary DNS names, root MX, bad values and duplicates are rejected before accessing API', async t => {
  const cf = mock(t);
  await assert.rejects(sending({records:[{...records[3],name:'mail'}]}), /邮箱入口/);
  for (const bad of [
    {...records[1], name:domain}, {...records[1], name:'@'}, {...records[1], name:'send.other.net'},
    {...records[1], value:'mx.third-party.net'}, {...records[2], value:'v=spf1 +all'},
    {...records[0], value:'n/a'}, {...records[3], value:'elsewhere.net'}, records[0]
  ]) await assert.rejects(sending({records:[records[0],bad]}), MailError);
  assert.deepEqual(cf.calls, []);
});

test('does not echo provider errors, redirects, network errors or secrets', async t => {
  const cf = mock(t);
  for (const status of [403,429,302,500,200]) {
    cf.fail = () => Response.json({success:false, errors:[{message:auth.token}]}, {status});
    await assert.rejects(configure('exact'), e => e instanceof MailError && !e.message.includes(auth.token) &&
      e.status === ([403,429].includes(status) ? status : 502));
  }
  cf.fail = () => { throw new Error(auth.token); };
  await assert.rejects(sending(), e => e instanceof MailError && !e.message.includes(auth.token));
  assert.deepEqual(cf.writes, []);
});
