import { createRemoteJWKSet, jwtVerify } from 'jose';
import { receive } from './incoming.js';
import { handle } from './mailbox.js';
import { MailError } from './common.js';
import { englishMessage } from './messages.js';

let jwks;
async function authenticate(request,env) {
  const url = new URL(request.url);
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (url.origin !== MAIL_ORIGIN || !token || !env.ACCESS_AUD || !env.ACCESS_ISSUER) return null;
  try {
    jwks ??= createRemoteJWKSet(new URL(env.ACCESS_ISSUER+'/cdn-cgi/access/certs'));
    const {payload} = await jwtVerify(token,jwks,{issuer:env.ACCESS_ISSUER,
      audience:env.ACCESS_AUD,algorithms:['RS256'],requiredClaims:['exp','iat','email']});
    const owners = JSON.parse(env.OWNERS);
    if (!Array.isArray(owners) || !owners.length ||
        !owners.every(owner => typeof owner === 'string' && /^[^@\s]+@[^@\s]+$/.test(owner.trim()))) return null;
    const email = payload.email.toLowerCase();
    return owners.some(owner => owner.trim().toLowerCase() === email) ? email : null;
  } catch { return null; }
}

export async function respond(request,env,user,ctx) {
  let res;
  const zh = request.headers.get('X-Mail-Language') === 'zh-CN';
  try {
    if (!user) throw new MailError('需要通过 Cloudflare Access 登录。',403);
    res = await handle(request,env,user,ctx);
    // Only management responses contain generated notices. Keep message bodies,
    // attachment downloads and configuration backup data untouched.
    const path = new URL(request.url).pathname;
    if (!zh && request.method === 'POST' && !path.endsWith('-backup') &&
        /^\/api\/(setup\/|mailboxes\b|forwarding$)/.test(path) &&
        res.headers.get('Content-Type')?.includes('application/json')) {
      const data = await res.json();
      for (const key of ['message','warning','dnsSummary']) {
        if (typeof data[key] === 'string') data[key] = englishMessage(data[key]);
      }
      for (const row of data.rows || []) if (row.reason) row.reason = englishMessage(row.reason);
      res = Response.json(data, {status:res.status,headers:res.headers});
    }
  } catch (error) {
    const known = error instanceof MailError;
    if (!known) console.error('Mail request failed',error.name);
    const message = known ? error.message : '处理失败，请稍后重试。';
    res = Response.json({error:zh ? message : englishMessage(message)},{status:known?error.status:500});
  }
  res.headers.set('Cache-Control','private, no-store');
  res.headers.set('Referrer-Policy','no-referrer');
  res.headers.set('X-Content-Type-Options','nosniff');
  res.headers.set('Cross-Origin-Resource-Policy','same-origin');
  if (!res.headers.has('Content-Security-Policy')) {
    res.headers.set('Content-Security-Policy',"default-src 'self'; object-src 'none'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  }
  return res;
}

export default {
  async fetch(request,env,ctx) { return respond(request,env,await authenticate(request,env),ctx); },
  email:receive
};
