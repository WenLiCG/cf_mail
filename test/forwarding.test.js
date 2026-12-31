import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Response as WorkerResponse } from 'miniflare';
import { local } from '../scripts/local.js';

const origin = 'https://mail.example.com';
const address = 'hello@example.com', other = 'team@example.com';
const oldTarget = 'archive@example.net', newTarget = 'backup@example.org';
const token = 'fixture_address_read_only';

async function fixture(t, bindings = {}, outbound) {
  const { mf, db, bucket, id } = await local(0, { bindings, outbound });
  t.after(() => mf.dispose());
  async function post(input, expected = 200, source = origin) {
    const response = await mf.dispatchFetch(origin + '/api/forwarding', {
      method: 'POST', body: JSON.stringify(input),
      headers: { Origin: source, 'X-Mail-Request': '1', 'Content-Type': 'application/json' }
    });
    const data = await response.json();
    assert.ok(!JSON.stringify(data).includes(token));
    if (expected === 'blocked') assert.ok(response.status >= 400, 'unexpected success');
    else assert.equal(response.status, expected, data.error);
    return data;
  }
  async function config() {
    const response = await mf.dispatchFetch(origin + '/api/config');
    assert.equal(response.status, 200);
    const data = await response.json();
    for (const value of [oldTarget, newTarget, token]) assert.ok(!JSON.stringify(data).includes(value));
    return data;
  }
  return { post, config, db, bucket, id };
}

test('legacy forward survives inspection, can be replaced, and stays off across pause and restore', async t => {
  const { post, config, db, bucket } = await fixture(t, {
    FORWARDS: JSON.stringify({ [address]: oldTarget }),
    VERIFIED: JSON.stringify([oldTarget, newTarget])
  });
  const initial = await post({ address });
  assert.equal(initial.enabled, true);
  assert.equal(initial.destination, oldTarget);
  assert.ok(initial.revision);
  assert.ok(initial.targets.includes(newTarget));
  assert.equal((await config()).mailboxes[0].forwarding, true);
  assert.equal((await bucket.list({ prefix: 'settings/' })).objects.length, 0);

  const changed = await post({ address, revision: initial.revision, enabled: true, destination: newTarget });
  assert.notEqual(changed.revision, initial.revision);
  await post({ address, revision: initial.revision, enabled: false }, 409);
  const current = await post({ address });
  assert.equal(current.destination, newTarget);
  assert.equal(current.enabled, true);
  await db.prepare('INSERT INTO removed_mailboxes VALUES (?,?)').bind(address, Date.now()).run();
  assert.equal((await config()).archived[0].forwarding, true);
  const paused = await post({ address });
  const off = await post({ address, revision: paused.revision, enabled: false });
  assert.equal(off.enabled, false);
  assert.equal(off.destination, newTarget);
  assert.equal((await config()).archived[0].forwarding, false);
  await db.prepare('DELETE FROM removed_mailboxes WHERE address=?').bind(address).run();
  const restored = await post({ address });
  assert.equal(restored.enabled, false);
  assert.equal(restored.destination, newTarget);
  assert.equal((await config()).mailboxes[0].forwarding, false);
  await post({ address, revision: restored.revision, enabled: true, destination: restored.destination });
  assert.equal((await config()).mailboxes[0].forwarding, true);
});

test('only authorized same-site changes to registered mailboxes and verified external targets are accepted', async t => {
  const { post, db } = await fixture(t, { VERIFIED: JSON.stringify([address, other, newTarget]) });
  await db.prepare('INSERT INTO mailboxes VALUES (?,?)').bind(other, 2).run();
  const original = await post({ address });
  assert.equal(original.enabled, false);
  assert.equal(original.destination, '');
  const change = { address, revision: original.revision, enabled: true, destination: newTarget };
  await post(change, 403, 'https://other.example.com');
  await post({ address: 'missing@example.com' }, 'blocked');
  await post({ ...change, address: 'missing@example.com' }, 'blocked');
  await post({ ...change, revision: undefined }, 'blocked');
  for (const destination of [address.toUpperCase(), other, oldTarget, 'invalid', '']) {
    await post({ ...change, destination }, 'blocked');
  }
  await db.prepare('INSERT INTO removed_mailboxes VALUES (?,?)').bind(other, Date.now()).run();
  await post({ ...change, destination: other }, 'blocked');
  assert.equal((await post({ address })).enabled, false);
  const saved = await post(change);
  assert.equal(saved.enabled, true);
  assert.equal(saved.destination, newTarget);
  assert.equal((await post({ address: other })).enabled, false);
});

test('Cloudflare verification is rechecked on save and cannot be bypassed by a stale verified list', async t => {
  const requests = [];
  let verified = true, denied = false;
  const { post } = await fixture(t, {
    MAIL_CF_ADDRESSES: token, VERIFIED: JSON.stringify([oldTarget])
  }, request => {
    const url = new URL(request.url);
    requests.push([request.method, url.origin + url.pathname, request.headers.get('Authorization')]);
    if (denied) return WorkerResponse.json({ success: false, errors: [{ code: 10000, message: token }] }, { status: 403 });
    return WorkerResponse.json({
      success: true, errors: [], messages: [],
      result: [
        { id: '1'.repeat(32), email: oldTarget, verified: null },
        { id: '2'.repeat(32), email: newTarget, verified: verified ? '2026-01-02T03:04:05Z' : null }
      ],
      result_info: { page: 1, per_page: 50, count: 2, total_pages: 1, total_count: 2 }
    });
  });
  const initial = await post({ address });
  assert.deepEqual(initial.targets, [newTarget]);
  const change = { address, revision: initial.revision, enabled: true, destination: newTarget };
  await post({ ...change, destination: oldTarget }, 'blocked');
  verified = false;
  await post(change, 'blocked');
  verified = true;
  const saved = await post(change);
  assert.equal(saved.enabled, true);
  denied = true;
  await post({ ...change, revision: saved.revision, destination: oldTarget }, 'blocked');
  const disabled = await post({ address, revision: saved.revision, enabled: false });
  assert.equal(disabled.enabled, false);
  assert.ok(requests.length >= 3);
  for (const request of requests) {
    assert.deepEqual(request, ['GET', 'https://api.cloudflare.com/client/v4/accounts/' +
      'a'.repeat(32) + '/email/routing/addresses', 'Bearer ' + token]);
  }
});

test('last forwarding result belongs to this mailbox and ignores newer mail with no forwarding attempt', async t => {
  const { post, db, id } = await fixture(t, { FORWARDS: JSON.stringify({ [address]: oldTarget }) });
  assert.equal((await post({ address })).last, null);
  const at = Date.now();
  await db.prepare("UPDATE messages SET forward_status='sent',created_at=? WHERE id=?").bind(at, id).run();
  const sent = (await post({ address })).last;
  assert.equal(sent.status, 'sent');
  assert.equal(sent.at, at);
  await db.prepare('INSERT INTO mailboxes VALUES (?,?)').bind(other, 2).run();
  for (const [i, mailbox, status] of [[1, address, 'failed'], [2, address, null], [3, other, 'sent']]) {
    await db.prepare('INSERT INTO messages (id,folder,mailbox,sender,recipient,subject,snippet,created_at,unread,status,forward_status) ' +
      "VALUES (?,'inbox',?,'sender@example.net',?,'test','',?,0,'received',?)")
      .bind(crypto.randomUUID(), mailbox, mailbox, at + i, status).run();
  }
  const last = (await post({ address })).last;
  assert.equal(last.status, 'failed');
  assert.equal(last.at, at + 1);
  await db.prepare("UPDATE messages SET forward_status='unknown' WHERE mailbox=? AND created_at=?").bind(address, at+2).run();
  assert.equal((await post({address})).last.status,'unknown');
});
