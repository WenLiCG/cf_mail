import { createRemoteJWKSet, jwtVerify } from 'jose';
import { receive } from './incoming.js';
import { handle } from './mailbox.js';
import { MailError } from './common.js';

let jwks;
async function authenticate(request,env) {
  const url = new URL(request.url);
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (url.origin !== MAIL_ORIGIN || !token || !env.ACCESS_AUD || !env.ACCESS_ISSUER) return null;
  try {
    jwks ??= createRemoteJWKSet(new URL(env.ACCESS_ISSUER+'/cdn-cgi/access/certs'));
    const {payload} = await jwtVerify(token,jwks,{issuer:env.ACCESS_ISSUER,
      audience:env.ACCESS_AUD,algorithms:['RS256'],requiredClaims:['exp','iat','email']});
    const email = payload.email.toLowerCase();
    return JSON.parse(env.OWNERS).includes(email) ? email : null;
  } catch { return null; }
}

export async function respond(request,env,user,ctx) {
  let res;
  try {
    if (!user) throw new MailError('需要通过 Cloudflare Access 登录。',403);
    res = await handle(request,env,user,ctx);
  } catch (error) {
    const known = error instanceof MailError;
    if (!known) console.error('Mail request failed',error.name);
    res = Response.json({error:known ? error.message : '处理失败，请稍后重试。'},{status:known?error.status:500});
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
