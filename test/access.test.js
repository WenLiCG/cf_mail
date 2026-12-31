import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import worker from '../dist/worker.js';
import { hostname } from '../scripts/host.js';

test('Access gates the production entry point with a signed identity and owner allowlist', async t => {
  const issuer = 'https://local.example.invalid';
  const audience = 'local-mail-app';
  const owners = ['first@example.invalid', 'second@example.invalid'];
  const env = { ACCESS_AUD: audience, ACCESS_ISSUER: issuer, OWNERS: JSON.stringify(owners) };
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const kid = 'test-only';
  const jwk = { ...await exportJWK(publicKey), kid, alg: 'RS256', use: 'sig' };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(String(url));
    return Response.json({ keys: [jwk] });
  });

  async function request(email, options = {}) {
    const token = await new SignJWT({ email })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(options.issuer ?? issuer)
      .setAudience([options.audience ?? audience])
      .setIssuedAt()
      .setExpirationTime(options.exp ?? '5m')
      .sign(options.key ?? privateKey);
    return worker.fetch(new Request(options.url ?? 'https://'+hostname+'/', {
      headers: {
        'Cf-Access-Jwt-Assertion': token,
        // An untrusted header must not override a missing or unauthorized signed email.
        'Cf-Access-Authenticated-User-Email': owners[0],
      },
    }), options.env ?? env);
  }

  for (const email of owners) {
    const response = await request(email);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/html/);
    assert.match(response.headers.get('cache-control'), /no-store/);
  }
  const other = await generateKeyPair('RS256');
  for (const [reason, email, options] of [
    ['other user', 'third@example.invalid', { url: 'https://'+hostname+'/api/config' }],
    ['missing identity', undefined, {}],
    ['expired token', owners[0], { exp: 1 }],
    ['wrong application', owners[0], { audience: 'another-app' }],
    ['wrong issuer', owners[0], { issuer: 'https://other.example.invalid' }],
    ['wrong signing key', owners[0], { key: other.privateKey }],
    ['unexpected origin', owners[0], { url: 'https://other.example.invalid/' }],
    ['missing allowlist', owners[0], { env: { ...env, OWNERS: undefined } }],
    ['string instead of allowlist', owners[0], { env: { ...env, OWNERS: JSON.stringify(owners[0]) } }],
    ['malformed allowlist', owners[0], { env: { ...env, OWNERS: JSON.stringify([owners[0], null]) } }],
  ]) {
    assert.equal((await request(email, options)).status, 403, reason);
  }
  assert.ok(requests.length > 0);
  assert.equal((await request(owners[0], {env:{...env, OWNERS:JSON.stringify([owners[0].toUpperCase()])}})).status,200);
  assert.deepEqual([...new Set(requests)], [issuer + '/cdn-cgi/access/certs']);
});
