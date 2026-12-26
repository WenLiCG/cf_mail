import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Response as WorkerResponse } from 'miniflare';
import { local } from '../scripts/local.js';
import { activeBinding, retireBindings } from '../src/secrets.js';

const base = 'https://mail.example.com';
const domain = 'example.com', address = 'hello@example.com', alias = 'admin@example.com';
const preview = 'mailboxes/resend-preview', remove = 'mailboxes/remove';
const cf = 'fixture_cloudflare', admin = 're_fixture_admin', oldKey = 're_fixture_old', newKey = 're_fixture_new';
const confirm = ({fingerprint}) => ({domain, releaseResend:{domain, fingerprint}});

async function fixture(t, bindings = {}) {
  const state = {
    found:true, id:crypto.randomUUID(), receiving:'disabled', zoneAccount:'a'.repeat(32),
    reads:[], writes:[], sends:[]
  };
  const {mf, id, db} = await local(0, {
    bindings:{
      MAIL_CF_ADMIN:cf, MAIL_RESEND_ADMIN:admin, RESEND_KEYS:'{}',
      FORWARDS:JSON.stringify({[address]:'archive@example.net'}), ...bindings
    },
    outbound(req) {
      const {host, pathname, searchParams} = new URL(req.url);
      const auth = req.headers.get('Authorization');
      if (host === 'api.resend.com' && pathname === '/emails') {
        state.sends.push(auth);
        return; // local() provides the simulated delivery response.
      }
      const read = req.method === 'GET';
      (read ? state.reads : state.writes).push(req.method + ' ' + host + pathname);
      if (read && host === 'api.cloudflare.com' && pathname === '/client/v4/zones' && auth === 'Bearer ' + cf) {
        const zone = {name:domain, id:'b'.repeat(32), account:{id:state.zoneAccount}, status:'active'};
        return WorkerResponse.json({success:true, result:searchParams.get('name') === domain ? [zone] : []});
      }
      if (host !== 'api.resend.com') return new WorkerResponse('', {status:403});
      if (read && pathname === '/domains' && [oldKey, newKey].some(k => auth === 'Bearer ' + k))
        return WorkerResponse.json({name:'restricted_api_key'}, {status:401});
      if (auth !== 'Bearer ' + admin) return new WorkerResponse('', {status:403});
      const info = {id:state.id, name:domain, status:'verified', capabilities:{sending:'enabled', receiving:state.receiving}};
      if (read && pathname === '/domains') {
        // A similar domain on the first page must never be selected for deletion.
        if (!searchParams.has('after')) return WorkerResponse.json({data:[{...info, id:'other', name:'sub.' + domain}], has_more:true});
        if (searchParams.get('after') === 'other') return WorkerResponse.json({data:state.found ? [info] : [], has_more:false});
      }
      if (state.found && pathname === '/domains/' + state.id) {
        if (read) return WorkerResponse.json(info);
        if (req.method === 'DELETE') {
          if (state.failure) return state.failure();
          state.found = false;
          return WorkerResponse.json({object:'domain', id:state.id, deleted:true});
        }
      }
      return new WorkerResponse('', {status:404});
    }
  });
  t.after(() => mf.dispose());
  async function api(path, data, blocked = false, origin = base) {
    const body = new Response(data instanceof FormData ? data : JSON.stringify(data));
    const res = await mf.dispatchFetch(base + '/api/' + path, data ? {
      method:'POST', body:await body.arrayBuffer(),
      headers:{Origin:origin, 'X-Mail-Language':'zh-CN', 'X-Mail-Request':'1', 'Content-Type':body.headers.get('content-type')}
    } : {});
    const result = await res.json();
    assert.doesNotMatch(JSON.stringify(result), /re_fixture_|fixture_cloudflare/);
    assert.ok(blocked ? !res.ok : res.ok, path + ' ' + res.status + ' ' + (result.error || ''));
    return result;
  }
  function send(blocked = false) {
    const form = new FormData();
    const mail = {id:crypto.randomUUID(), from:address, to:'recipient@example.net', subject:'local', text:'mock'};
    for (const [name, value] of Object.entries(mail)) form.set(name, value);
    return api('send', form, blocked);
  }
  return {api, state, id, db, send};
}

test('release confirms one exact Resend domain and leaves history, forwards and subdomains intact', async t => {
  const {api, state, id, send} = await fixture(t);
  const sub = 'team@sub.example.com';
  for (const name of [alias, sub]) await api('mailboxes', {address:name});
  await api('setup/key', {address, sendKey:oldKey});
  const plan = await api(preview, {domain});
  assert.equal(plan.domain, domain);
  assert.equal(plan.found, true);
  assert.deepEqual(plan.addresses, [alias, address]);
  assert.ok(plan.fingerprint);
  assert.deepEqual(state.writes, []);
  const result = await api(remove, confirm(plan));
  assert.equal(result.count, 2);
  assert.match(result.message, /已暂停 2 个邮箱/);
  assert.match(result.message, /Resend/);
  assert.deepEqual(state.writes, ['DELETE api.resend.com/domains/' + state.id]);
  const config = await api('config');
  assert.ok(config.archived.every(row=>row.released));
  assert.deepEqual(config.mailboxes.map(m => m.address), [sub]);
  assert.equal(config.archived.find(m => m.address === address).forwarding, true);
  assert.equal((await api('messages/' + id)).files[0].name, 'demo.txt');
  await api('mailboxes', {address});
  assert.equal((await api('config')).mailboxes.find(m => m.address === address).send, 'off');
  await send(true);
  assert.deepEqual(state.sends, []);
});

test('local removal keeps Resend until explicitly released from the archive, restore ignores the retired Worker secret', async t => {
  const {api, state, send} = await fixture(t, {RESEND_KEYS:JSON.stringify({[domain]:oldKey})});
  await api(remove, {domain});
  assert.deepEqual([...state.reads, ...state.writes], []);
  const plan = await api(preview, {domain});
  assert.deepEqual(plan.addresses, []);
  assert.equal((await api(remove, confirm(plan))).count, 0);
  assert.deepEqual(state.writes, ['DELETE api.resend.com/domains/' + state.id]);
  await api('mailboxes', {address});
  assert.equal((await api('config')).mailboxes[0].send, 'off');
  await send(true);
  await api('setup/key', {address, sendKey:oldKey}, true);
  await api('setup/key', {address, sendKey:newKey});
  await send();
  assert.deepEqual(state.sends, ['Bearer ' + newKey]);
});

test('retire both static bindings and allow only a genuinely rotated credential to replace them', async()=>{
  const env = {RESEND_KEYS:JSON.stringify({[domain]:oldKey}),RESEND_EXAMPLE_COM:'dedicated-test'};
  const retired = await retireBindings(env,domain);
  assert.doesNotMatch(retired,/re_fixture_old|dedicated-test/);
  assert.equal(await activeBinding(env,address,retired),null);
  delete env.RESEND_EXAMPLE_COM;
  assert.equal(await activeBinding(env,address,retired),null);
  env.RESEND_EXAMPLE_COM = newKey;
  assert.equal(await activeBinding(env,address,retired),newKey);
  const next = await retireBindings(env,domain,retired);
  assert.equal(await activeBinding({...env,RESEND_EXAMPLE_COM:'dedicated-test'},address,next),null);
});

test('an absent provider domain allows confirmed local cleanup without remote writes', async t => {
  const {api, state} = await fixture(t);
  await api('setup/key', {address, sendKey:oldKey});
  state.found = false;
  const plan = await api(preview, {domain});
  assert.equal(plan.found, false);
  state.found = true;
  await api(remove, confirm(plan), true);
  state.found = false;
  await api(remove, confirm(await api(preview, {domain})));
  await api('mailboxes', {address});
  assert.equal((await api('config')).mailboxes[0].send, 'off');
  assert.deepEqual(state.writes, []);
});

test('forged, stale, single-address or cross-origin requests cannot release a domain', async t => {
  const {api, state} = await fixture(t);
  await api(preview, {domain:'not-registered.net'}, true);
  assert.deepEqual(state.reads, []);
  const plan = await api(preview, {domain});
  const payload = confirm(plan);
  await api(remove, payload, true, 'https://other.example.com');
  await api(remove, {address, releaseResend:payload.releaseResend}, true);
  await api(remove, {domain, releaseResend:true}, true);
  await api(remove, {domain, releaseResend:{domain:'different.net', fingerprint:plan.fingerprint}}, true);
  await api(remove, confirm({fingerprint:'forged'}), true);
  const first = state.id;
  state.id = crypto.randomUUID();
  await api(remove, payload, true);
  state.id = first;
  state.zoneAccount = 'c'.repeat(32);
  await api(remove, payload, true);
  state.zoneAccount = 'a'.repeat(32);
  state.receiving = 'enabled';
  await api(remove, payload, true);
  state.receiving = 'disabled';
  await api('mailboxes', {address:alias});
  await api(remove, payload, true);
  assert.deepEqual(state.writes, []);
  assert.equal((await api('config')).mailboxes.length, 2);
});

test('temporary credentials cannot authorize a Resend domain deletion', async t => {
  const {api, state} = await fixture(t, {MAIL_RESEND_ADMIN:'', MAIL_CF_ADMIN:''});
  const input = {domain, cfToken:cf, resendToken:admin};
  await api(preview, input, true);
  await api(remove, {...input, ...confirm({fingerprint:'forged'})}, true);
  assert.deepEqual([...state.reads, ...state.writes], []);
  assert.equal((await api('config')).mailboxes.length, 1);
});

test('managed credentials cannot release domains outside the configured scope', async t => {
  const {api, state} = await fixture(t, {
    MAIL_SETUP:JSON.stringify({accountId:'a'.repeat(32), wrappingKey:btoa('x'.repeat(32)), domains:['sub.example.com']})
  });
  await api(preview, {domain}, true);
  await api(remove, confirm({fingerprint:'forged'}), true);
  assert.deepEqual([...state.reads, ...state.writes], []);
  assert.equal((await api('config')).mailboxes.length, 1);
});

test('rejected or inconsistent provider deletion preserves local mailboxes and sender key and allows retry', async t => {
  const {api, state, db} = await fixture(t);
  await api('setup/key', {address, sendKey:oldKey});
  const key = () => db.prepare('SELECT sealed_key FROM sender_keys WHERE domain=?').bind(domain).first();
  const before = await key();
  for (const failure of [
    () => WorkerResponse.json({message:admin}, {status:429}),
    () => WorkerResponse.json({object:'domain', id:'different', deleted:true})
  ]) {
    state.failure = failure;
    await api(remove, confirm(await api(preview, {domain})), true);
    assert.equal((await api('config')).mailboxes[0].send, 'resend');
    assert.deepEqual(await key(), before);
  }
  state.failure = null;
  await api(remove, confirm(await api(preview, {domain})));
  assert.equal(state.found, false);
  assert.deepEqual((await api('config')).mailboxes, []);
});
