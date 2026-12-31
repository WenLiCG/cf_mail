import { address, json, MailError } from './common.js';
import { readMailRecords, sendingRecord } from './cloudflare.js';
import { inspectResendDomain, sendingRecords } from './resend.js';
import { allowed } from './domains.js';
import { settings } from './secrets.js';

const cloudflare = 'https://cloudflare-dns.com/dns-query';
const google = 'https://dns.google/resolve';
const typeIds = { CNAME:5, MX:15, TXT:16 };
const host = value => String(value || '').toLowerCase().replace(/\.$/,'');

function checksFor(domain) {
  return [
    {key:'mx', name:domain, type:'MX', pattern:/^[a-z0-9-]+\.mx\.cloudflare\.net$/i},
    {key:'dkim', name:'resend._domainkey.'+domain, type:'TXT', pattern:/(?:^|;)\s*p=[a-z0-9+/]{10,}/i},
    {key:'spf', name:'send.'+domain, type:'TXT', pattern:/^v=spf1\s+(?:.*\s)?\+?include:amazonses\.com(?:\s|$)/i},
    {key:'returnMx', name:'send.'+domain, type:'MX', pattern:/^feedback-smtp\.[a-z0-9-]+\.amazonses\.com$/i},
    {key:'rsend', name:'rsend.'+domain, type:'CNAME', pattern:/^send\.forge\.rmta\.net$/i}
  ];
}

// DoH may return split, quoted TXT values and prefixes MX targets with the
// priority. The zone API returns the priority separately.
function matches(check, content, priority) {
  if (typeof content!=='string') return false;
  const value = check.type==='TXT' ? content.trim().replace(/^"|"$/g,'').replace(/"\s*"/g,'') :
    host(content.trim().replace(/^\d+\s+/,''));
  if (check.expected) {
    const weight = priority ?? Number(content.trim().match(/^(\d+)\s+/)?.[1]);
    return value===check.expected.content && (check.type!=='MX' || weight===check.expected.priority);
  }
  return check.pattern.test(value);
}

// Only the explicit mailbox check compares values. A list refresh must not
// exhaust the team's Resend limit by looking up every domain.
async function compareSending(domain,env,checks) {
  const config = settings(env);
  if (!env.MAIL_CF_ADMIN || !env.MAIL_RESEND_ADMIN || !allowed(config,domain)) return;
  const sending = checks.filter(c=>c.key!=='mx');
  const rows = await readMailRecords({token:env.MAIL_CF_ADMIN,accountId:config.accountId,
    domain,names:sending.map(c=>c.name)});
  const info = await inspectResendDomain(env.MAIL_RESEND_ADMIN.trim(),domain);
  if (!info) return;
  const targets = sendingRecords(info).map(record=>sendingRecord(domain,record));
  const values = sending.map(c=>targets.find(r=>c.name===r.name && c.type===r.type));
  if (values.filter(Boolean).length!==targets.length || sending.some((c,i)=>!values[i] && c.key!=='rsend')) return;
  for (const [i,c] of sending.entries()) {
    if (!values[i]) continue;
    c.expected = values[i];
    const existing = rows.filter(r=>host(r.name)===c.name);
    const same = existing.filter(r=>r.type===c.type);
    c.conflict = existing.some(r=>r.type!==c.type && (r.type==='NS'||r.type==='CNAME'||c.type==='CNAME')) ||
      same.length>1 || same.some(r=>r.proxied || !matches(c,r.content,r.priority));
    c.configured = !c.conflict && same.length===1;
  }
  return true;
}

async function lookup(endpoint,check) {
  const query = new URLSearchParams({name:check.name,type:check.type});
  try {
    const res = await fetch(endpoint+'?'+query,{cache:'no-store',redirect:'manual',
      headers:{Accept:'application/dns-json'},signal:AbortSignal.timeout(4500)});
    if (!res.ok) return null;
    const data = await res.json();
    if (data.TC || ![0,3].includes(data.Status)) return null;
    return data.Status===0 && (data.Answer || []).some(row=>
      row.type===typeIds[check.type] && host(row.name)===check.name && matches(check,row.data));
  } catch { return null; }
}

async function publicSource(check) {
  const primary = await lookup(cloudflare,check);
  if (primary) return 'cloudflare';
  const fallback = await lookup(google,check);
  if (fallback) return 'google';
  return primary===null || fallback===null ? 'error' : 'missing';
}

export async function dnsCheck(domain,env,compare=false) {
  if (!domain || address('a@'+domain)!=='a@'+domain || !await env.DB.prepare(
    'SELECT 1 FROM mailboxes WHERE substr(address,instr(address,?)+1)=? LIMIT 1').bind('@',domain).first())
    throw new MailError('请先添加属于该域名的邮箱。');
  let checks = checksFor(domain);
  let compared = false;
  if (compare) {
    try { compared = !!await compareSending(domain,env,checks); }
    catch { /* Management outages must not disable public DNS diagnostics. */ }
  }
  // An optional alias may belong to another application. Only diagnose it
  // when Resend requires it or we have no provider-specific record list.
  if (compared) checks = checks.filter(c=>c.key==='mx' || c.expected);
  const sources = Object.fromEntries(await Promise.all(checks.map(async c=>{
    if (c.conflict) return [c.key,'conflict'];
    // A previous public answer may outlive a record that was just removed.
    if (c.configured===false) return [c.key,'missing'];
    const source = await publicSource(c);
    if (c.configured && ['missing','error'].includes(source)) return [c.key,'configured'];
    return [c.key,source];
  })));
  const unresolved = checks.filter(c=>c.configured===undefined && ['missing','error'].includes(sources[c.key]));
  const result = {sources};
  if (compare) result.resendCheck = compared ? 'matched' : 'unavailable';
  if (compared) result.requiredSending = checks.filter(c=>c.expected).map(c=>c.key);
  if (unresolved.length && env.MAIL_CF_ADMIN) {
    try {
      const config = settings(env);
      if (allowed(config,domain)) {
        const rows = await readMailRecords({token:env.MAIL_CF_ADMIN,accountId:config.accountId,
          domain,names:unresolved.map(c=>c.name)});
        for (const c of unresolved) {
          if (rows.some(r=>host(r.name)===c.name && r.type===c.type && !r.proxied && matches(c,r.content)))
            sources[c.key]='configured';
        }
      }
    } catch { result.zoneUnavailable=true; }
  }
  // Old clients still get public resolution only. A zone entry alone is
  // neither public DNS confirmation nor proof of Resend verification.
  for (const {key} of checks) result[key]=['cloudflare','google'].includes(sources[key]);
  return json(result);
}
