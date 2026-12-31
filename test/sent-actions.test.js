import { test } from 'node:test';
import assert from 'node:assert/strict';
import { local } from '../scripts/local.js';

const origin = 'https://mail.example.com';
const sender = 'hello@example.com', other = 'other@example.com';
const recipients = 'one@example.org, two@example.org';

async function fixture(t) {
  const setup = await local();
  const { mf, db, calls } = setup;
  t.after(() => mf.dispose());
  await db.prepare('INSERT INTO mailboxes VALUES (?,2)').bind(other).run();
  async function send(fields = {}, expected = 200, files = []) {
    const form = new FormData();
    const id = fields.id || crypto.randomUUID();
    const values = { id, from: sender, to: recipients, subject: 'Test', text: 'Test body', ...fields };
    for (const [key, value] of Object.entries(values)) {
      for (const entry of [value].flat()) form.append(key, entry);
    }
    for (const [name, content] of files) form.append('files', new Blob([content]), name);
    const request = new Response(form);
    const before = calls.length;
    const response = await mf.dispatchFetch(origin+'/api/send', {
      method: 'POST', body: await request.arrayBuffer(),
      headers: { Origin: origin, 'X-Mail-Request': '1', 'content-type': request.headers.get('content-type') }
    });
    const data = await response.json();
    assert.equal(response.status, expected, data.error);
    if (expected === 200) assert.deepEqual(data, { id, status: 'sent' });
    else assert.equal(calls.length, before);
    return id;
  }
  return { ...setup, send };
}

test('sent replies preserve the sender and recipients without copying files or using a delivery UUID as a thread ID', async t => {
  const { send, calls, db, id } = await fixture(t);
  const original = await send({}, 200, [['note.txt', 'original']]);
  await db.prepare('UPDATE messages SET provider_id=? WHERE id=?').bind(crypto.randomUUID(), original).run();
  await send({ replyId: original, subject: 'Re: Test', to: recipients+', ONE@example.org' });
  assert.deepEqual(calls.at(-1).data, {
    from: sender, to: recipients.split(', '), subject: 'Re: Test', text: 'Test body'
  });
  await send({ replyId: original, from: other }, 400);
  await send({ replyId: id, from: other }, 400);
  const reply = await send({ replyId: id });
  await send({ replyId: reply, to: 'one@example.org' });
  assert.deepEqual(calls.at(-1).data.headers, {
    'In-Reply-To': '<original@example.org>', References: '<original@example.org>'
  });
  await db.prepare('UPDATE messages SET provider_id=? WHERE id=?').bind('<sent@example.com>', reply).run();
  await send({ replyId: reply });
  assert.equal(calls.at(-1).data.headers['In-Reply-To'], '<sent@example.com>');
  await db.prepare('INSERT INTO removed_mailboxes VALUES (?,1)').bind(sender).run();
  await send({ replyId: original }, 403);
});

test('forwarding uses selected original files in order followed by new files, with editable sender and no thread headers', async t => {
  const { send, id, calls, mf, db } = await fixture(t);
  const original = await send({ replyId: id }, 200, [['a.txt','A'], ['b.txt','BB'], ['c.txt','CCC']]);
  const forward = {
    id: crypto.randomUUID(), forwardId: original, forwardFiles: ['2','0'],
    from: other, to: 'new@example.net', subject: 'Fwd: Test', text: 'Forwarded body'
  };
  const extra = [['d.txt', 'DDDD']];
  await db.prepare('INSERT INTO removed_mailboxes VALUES (?,1)').bind(sender).run();
  await send(forward, 403, extra);
  await send({from:other,forwardId:original}, 403);
  await db.prepare('DELETE FROM removed_mailboxes WHERE address=?').bind(sender).run();
  await send(forward, 200, extra);
  assert.deepEqual(calls.at(-1).data, {
    from: other, to: ['new@example.net'], subject: 'Fwd: Test', text: 'Forwarded body',
    attachments: [
      { filename: 'c.txt', content: 'Q0ND' },
      { filename: 'a.txt', content: 'QQ==' },
      { filename: 'd.txt', content: 'RERERA==' }
    ]
  });
  assert.equal(await (await mf.dispatchFetch(origin+'/api/messages/'+forward.id+'/0')).text(), 'CCC');
  await send(forward, 200, extra);
  assert.equal(calls.length, 2);
  await send({ ...forward, forwardFiles: ['1'] }, 409, extra);
  await send({ forwardId: original });
  assert.equal(calls.at(-1).data.attachments, undefined);
});

test('invalid sent sources and missing or ambiguous original files are rejected before delivery', async t => {
  const { send, id, db, bucket } = await fixture(t);
  const original = await send({}, 200, [['a.txt','abc']]);
  for (const fields of [
    { replyId: original, forwardId: original }, { replyId: [original,original] },
    { forwardId: [original, original] }, { forwardId: id }, { forwardFiles: '0' },
    { replyId: original, forwardFiles: '0' }, { forwardId: '' }, { replyId: crypto.randomUUID() }
  ]) await send(fields, 400);
  for (const indices of [['0','0'], ['-1'], ['1'], ['0.0'], ['00'], [''], ['0,1']]) {
    await send({ forwardId: original, forwardFiles: indices }, 400);
  }
  for (const state of ['pending','unknown','failed','trash']) {
    await db.prepare('UPDATE messages SET status=?,trashed=? WHERE id=?')
      .bind(state === 'trash' ? 'sent' : state, Number(state === 'trash'), original).run();
    await send({ replyId: original }, 400);
    await send({ forwardId: original, forwardFiles: '0' }, 400);
  }
  await db.prepare('UPDATE messages SET trashed=0 WHERE id=?').bind(original).run();
  await bucket.delete('sent/'+original);
  await send({ forwardId: original, forwardFiles: '0' }, 503);
});

test('the 10 file and 5 MiB limits apply across original and uploaded attachments', async t => {
  const { send } = await fixture(t);
  const original = await send({}, 200, [['a.txt', 'x']]);
  const forward = { forwardId: original, forwardFiles: '0' };
  await send(forward, 400, Array.from({length: 10}, (_,i) => [i+'.txt', 'b']));
  await send(forward, 400, [['big.bin',new Uint8Array(5*1024*1024)]]);
});
