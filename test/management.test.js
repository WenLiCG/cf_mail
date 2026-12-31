import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Response as WorkerResponse } from 'miniflare';
import { local } from '../scripts/local.js';

const origin = 'https://mail.example.com';
const original = 'hello@example.com', other = 'sales@team.example.org', alias = 'info@team.example.org';
const domain = 'team.example.org';
const sendingKey = 're_' + 's'.repeat(34), newKey = 're_' + 'n'.repeat(34);
const fullKey = 're_' + 'f'.repeat(34), badKey = 're_' + 'x'.repeat(34);
const secret = 're_' + 'w'.repeat(34), inactiveKey = 're_' + 'i'.repeat(34);

async function fixture(t) {
  const authorizations = [], probes = [];
  const { mf, db, id, calls, bucket } = await local(0, {
    bindings: { RESEND_EXAMPLE_COM: secret, FORWARDS: JSON.stringify({ [original]: 'archive@example.net' }) },
    outbound(request) {
      const url = new URL(request.url);
      const auth = request.headers.get('Authorization');
      if (url.origin !== 'https://api.resend.com') return;
      if (url.pathname === '/emails') {
        authorizations.push(auth);
        return; // The local transport records the message body and returns a mock ID.
      }
      if (request.method === 'GET' && url.pathname === '/domains') {
        probes.push(auth);
        if (auth === 'Bearer ' + fullKey) return WorkerResponse.json({ data: [], has_more: false });
        if (auth === 'Bearer ' + inactiveKey) return WorkerResponse.json({
          name: 'restricted_api_key', message: 'API key is not active', statusCode: 403
        }, { status: 403 });
        const restricted = [sendingKey, newKey].some(k => auth === 'Bearer ' + k);
        return WorkerResponse.json({
          name: restricted ? 'restricted_api_key' : 'validation_error',
          message: restricted ? 'This API key is restricted to only send emails.' : 'API key is invalid',
          statusCode: 401
        }, { status: 401 });
      }
      return new WorkerResponse(null, { status: 405 });
    }
  });
  t.after(() => mf.dispose());
  const get = async path => {
    const response = await mf.dispatchFetch(origin + '/api/' + path);
    assert.equal(response.status, 200);
    return response.json();
  };
  async function post(path, input, expected = 200, source = origin) {
    const data = new Response(input instanceof FormData ? input : JSON.stringify(input));
    const response = await mf.dispatchFetch(origin + '/api/' + path, {
      method: 'POST', body: await data.arrayBuffer(),
      headers: { Origin: source, 'X-Mail-Language': 'zh-CN', 'X-Mail-Request': '1', 'Content-Type': data.headers.get('content-type') }
    });
    const result = await response.json();
    assert.equal(response.status, expected, path + ' ' + (result.error || response.status));
    for (const key of [secret, sendingKey, fullKey, badKey, inactiveKey, newKey]) assert.ok(!JSON.stringify(result).includes(key));
    return result;
  }
  function send(from, expected) {
    const form = new FormData();
    for (const [k, v] of Object.entries({
      id: crypto.randomUUID(), from, to: 'recipient@example.net', subject: 'local test', text: '本地模拟发信'
    })) form.set(k, v);
    return post('send', form, expected);
  }
  const keys = async () => (await db.prepare('SELECT * FROM sender_keys ORDER BY domain').all()).results;
  return { get, post, send, keys, id, bucket, authorizations, probes, calls, db };
}

test('pausing one address keeps inbox, attachments and forwarding settings, but blocks sending until restored', async t => {
  const { get, post, send, id, authorizations, calls } = await fixture(t);
  const sibling = 'other@example.com';
  await post('mailboxes', { address: sibling });
  await post('mailboxes/remove', { address: original }, 403, 'https://other.example.com');
  await post('mailboxes/remove', { address: original, domain: 'example.com' }, 400);
  assert.equal((await get('config')).mailboxes.length, 2);
  const paused = await post('mailboxes/remove', { address: original });
  assert.equal(paused.count, 1);
  assert.match(paused.message, /已暂停/);
  assert.match((await post('mailboxes/remove', { address: original }, 404)).error, /没有可暂停的邮箱/);
  const config = await get('config');
  assert.deepEqual(config.mailboxes.map(box => box.address), [sibling]);
  assert.deepEqual(config.archived.map(box => box.address), [original]);
  assert.equal(config.archived[0].forwarding, true);
  assert.equal((await get('messages?address=' + original)).items[0].id, id);
  const letter = await get('messages/' + id);
  assert.match(letter.text, /本地演示邮件/);
  assert.equal(letter.files[0].name, 'demo.txt');
  assert.match((await send(original, 403)).error, /已暂停/);
  assert.equal(calls.length, 0);
  await send(sibling);
  await post('mailboxes', { address: original });
  const restored = await get('config');
  assert.deepEqual(restored.archived, []);
  assert.equal(restored.mailboxes.find(box => box.address === original).forwarding, true);
  await send(original);
  assert.deepEqual(authorizations, ['Bearer ' + secret, 'Bearer ' + secret]);
});

test('a sealed sending key is shared by exact domain and survives domain removal with sent mail intact', async t => {
  const { get, post, send, keys, bucket, probes, authorizations } = await fixture(t);
  const subdomain = 'info@sub.' + domain;
  for (const address of [other, alias, subdomain]) await post('mailboxes', { address });
  await post('setup/key', { address: other, sendKey: sendingKey });
  assert.deepEqual(probes, ['Bearer ' + sendingKey]);
  const saved = await keys();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].domain, domain);
  const [version, iv, ciphertext] = saved[0].sealed_key.split('.');
  assert.equal(version, 'v1');
  assert.equal(Buffer.from(iv, 'base64').length, 12);
  assert.equal(Buffer.from(ciphertext, 'base64').length, sendingKey.length + 16);
  assert.ok(!JSON.stringify(saved).includes(sendingKey));
  const config = await get('config');
  assert.ok(!JSON.stringify(config).includes(sendingKey));
  const box = address => config.mailboxes.find(item => item.address === address);
  for (const address of [other, alias]) {
    assert.equal(box(address).send, 'resend');
    assert.equal(box(address).keySource, 'database');
  }
  assert.equal(box(original).keySource, 'secret');
  assert.equal(box(subdomain).send, 'off');
  await send(subdomain, 400);
  const sent = await send(alias);
  assert.deepEqual(authorizations, ['Bearer ' + sendingKey]);
  assert.ok(!(await (await bucket.get('sent/' + sent.id)).text()).includes(sendingKey));
  assert.equal((await post('mailboxes/remove', { domain })).count, 2);
  const removed = await get('config');
  assert.deepEqual(removed.archived.map(row => row.address).sort(), [alias, other]);
  assert.deepEqual(removed.mailboxes.map(row => row.address).sort(), [original, subdomain]);
  assert.equal((await get('messages?folder=sent&address=' + alias)).items[0].id, sent.id);
  assert.equal((await get('messages/' + sent.id)).text, '本地模拟发信');
  assert.deepEqual(await keys(), saved);
  await post('setup/key', { address: other, sendKey: newKey, replace: true }, 404);
  assert.deepEqual(probes, ['Bearer ' + sendingKey]);
  await send(other, 403);
  await send(alias, 403);
  await send(original);
  await post('mailboxes', { address: alias });
  await send(alias);
  await send(other, 403);
  assert.deepEqual(authorizations, ['Bearer ' + sendingKey, 'Bearer ' + secret, 'Bearer ' + sendingKey]);
  assert.deepEqual(await keys(), saved);
});

test('the import endpoint refuses full access, invalid keys and attempts to overwrite Worker secrets', async t => {
  const { post, send, keys, probes, authorizations } = await fixture(t);
  await post('mailboxes', { address: other });
  await post('setup/key', { address: other, sendKey: sendingKey }, 403, 'https://other.example.com');
  await post('setup/key', { address: original, sendKey: sendingKey, replace: true }, 409);
  assert.deepEqual(probes, []);
  await post('setup/key', { address: other, sendKey: fullKey }, 400);
  await post('setup/key', { address: other, sendKey: badKey }, 400);
  await post('setup/key', { address: other, sendKey: inactiveKey }, 400);
  assert.ok(probes.includes('Bearer ' + fullKey));
  assert.ok(probes.includes('Bearer ' + badKey));
  assert.deepEqual(await keys(), []);
  await send(original);
  await post('setup/key', { address: other, sendKey: sendingKey });
  const saved = await keys();
  await post('setup/key', { address: other, sendKey: newKey }, 409);
  await post('setup/key', { address: other, sendKey: fullKey, replace: true }, 400);
  assert.deepEqual(await keys(), saved);
  await send(other);
  await post('setup/key', { address: other, sendKey: newKey, replace: true });
  assert.notEqual((await keys())[0].sealed_key, saved[0].sealed_key);
  await send(other);
  assert.deepEqual(authorizations, ['Bearer ' + secret, 'Bearer ' + sendingKey, 'Bearer ' + newKey]);
});

test('a D1 ciphertext copied to another domain cannot authorize mail there', async t => {
  const { post, send, db, authorizations } = await fixture(t);
  await post('mailboxes', { address: other });
  await post('mailboxes', { address: 'hello@unrelated.example.org' });
  await post('setup/key', { address: other, sendKey: sendingKey });
  await db.prepare("INSERT INTO sender_keys SELECT 'unrelated.example.org',sealed_key,updated_at FROM sender_keys WHERE domain=?")
    .bind(domain).run();
  await send('hello@unrelated.example.org', 503);
  assert.deepEqual(authorizations, []);
  await send(other);
  assert.deepEqual(authorizations, ['Bearer ' + sendingKey]);
});

test('registration cannot turn an active external destination into a local address', async t => {
  const { post, get } = await fixture(t);
  const address = 'archive@example.net';
  await post('mailboxes', { address }, 409);
  assert.equal((await get('config')).mailboxes.length, 1);
  const current = await post('forwarding',{address:original});
  await post('forwarding',{address:original, revision:current.revision,enabled:false});
  await post('mailboxes',{address});
});

test('setup locks protect only the busy domain and expire after an interrupted setup', async t => {
  const { post, db, probes } = await fixture(t);
  await post('mailboxes', { address: other });
  await db.prepare("INSERT INTO setup_locks VALUES(?,'other-admin',?)").bind(domain, Date.now() + 60000).run();
  await post('setup/key', { address: other, sendKey: sendingKey }, 409);
  await post('mailboxes/remove', { domain }, 409);
  assert.deepEqual(probes, []);
  await post('mailboxes', { address: 'unrelated@example.com' });
  await db.prepare('UPDATE setup_locks SET expires=0 WHERE domain=?').bind(domain).run();
  await post('setup/key', { address: other, sendKey: sendingKey });
  assert.equal(await db.prepare('SELECT * FROM setup_locks').first(), null);
});
