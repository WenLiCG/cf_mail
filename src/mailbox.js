import { readIncoming } from './incoming.js';
import { address, filename, json, bodyWithin, MailError } from './common.js';
import { configuration, manage } from './domains.js';
import { send } from './send.js';
import { dnsCheck } from './dns.js';
import { forwarding } from './forwarding.js';

const columns = 'id,folder,mailbox,sender,recipient,subject,snippet,created_at,unread,attachments,status,trashed,forward_status';
const pendingWindow = 5 * 60 * 1000;

// The last attempt time is refreshed when a failed send is reclaimed. A timed
// out attempt needs reconciliation, never automatic redelivery.
function visibleStatus(row) {
  if (row.folder === 'sent' && row.status === 'pending' && row.created_at <= Date.now()-pendingWindow)
    return {...row,status:'unknown'};
  return row;
}

async function confirmSent(env,id) {
  if (!await env.STORAGE.head('sent/'+id))
    throw new MailError('邮件内容暂不可用，请核对保存状态。',503);
  const result = await env.DB.prepare("UPDATE messages SET status='sent',provider_id=coalesce(provider_id,'manual') "+
    "WHERE id=? AND folder='sent' AND trashed=0 AND (status='unknown' OR (status='pending' AND created_at<=?))")
    .bind(id,Date.now()-pendingWindow).run();
  if (!result.meta.changes) throw new MailError('仅可确认未移入回收站且发送状态待核对的邮件。',409);
  return json({ok:true});
}

async function list(env, params) {
  const folder = params.get('folder') || 'inbox';
  const mailbox = params.get('address');
  const page = Number(params.get('page') || 1);
  const q = (params.get('q') || '').trim().slice(0,100);
  if (!['sent','inbox','trash'].includes(folder) || !Number.isSafeInteger(page) || page < 1 || page > 100000)
    throw new MailError('无效的文件夹或页码。');
  const clauses = [folder === 'trash' ? 'trashed=1' : "trashed=0 AND folder=?"];
  const args = folder === 'trash' ? [] : [folder];
  const filter = mailbox ? ' AND mailbox=?' : '';
  const normalized = mailbox && address(mailbox);
  if (mailbox) {
    clauses.push('mailbox=?');
    args.push(normalized);
  }
  if (q) {
    clauses.push("instr(lower(sender||' '||recipient||' '||subject||' '||snippet), lower(?)) > 0");
    args.push(q);
  }
  const [rows, counts] = await env.DB.batch([
    env.DB.prepare('SELECT '+columns+' FROM messages WHERE '+clauses.join(' AND ')+' ORDER BY created_at DESC,id DESC LIMIT 31 OFFSET ?').bind(...args,(page-1)*30),
    env.DB.prepare("SELECT count(*) AS n FROM messages WHERE unread=1 AND folder='inbox' AND trashed=0"+filter).bind(...(mailbox ? [normalized] : []))
  ]);
  return json({items:rows.results.slice(0,30).map(visibleStatus),more:rows.results.length>30,unread:counts.results[0].n});
}

function download(data, name) {
  return new Response(data,{headers:{
    'Content-Type':'application/octet-stream',
    'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(filename(name).toWellFormed()).replace(/['()*]/g,v=>'%'+v.charCodeAt(0).toString(16)),
    'Content-Security-Policy':"sandbox; default-src 'none'"
  }});
}

function safeHtml(source) {
  // Strip active tags and navigable URLs even inside the sandbox.
  const blocked = 'meta,base,script,link,object,embed,iframe,frame,frameset,svg,math,video,audio,source,style,template';
  const response = new Response(source,{headers:{
    'Content-Type':'text/html; charset=utf-8',
    'Content-Security-Policy':"sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
  }});
  return new HTMLRewriter().on(blocked,{element(e){ e.remove(); }})
    .on('*',{element(e){
      for (const [name] of [...e.attributes]) {
        if (!['style','align','width','height','alt','title','colspan','rowspan','dir','lang'].includes(name)) e.removeAttribute(name);
      }
    }}).transform(response);
}

async function detail(env,id,part) {
  const row = await env.DB.prepare('SELECT '+columns+' FROM messages WHERE id=?').bind(id).first();
  if (!row) throw new MailError('邮件不存在。',404);
  const inbound = row.folder === 'inbox';
  const url = '/api/messages/'+id;
  if (inbound && part === 'raw') {
    const obj = await env.STORAGE.get('inbox/'+id);
    if (!obj) throw new MailError('原始邮件暂不可用。',503);
    return download(obj.body, 'message.eml');
  }
  let data;
  try {
    data = inbound ? await readIncoming(env,id) : await (await env.STORAGE.get('sent/'+id))?.json();
  } catch {
    console.warn('Message content unavailable');
  }
  if (!data) {
    if (part) throw new MailError('邮件内容暂不可用，请核对保存状态。',503);
    return json({...visibleStatus(row),contentUnavailable:true,text:'',files:[],raw_url:inbound ? url+'/raw' : null});
  }
  const attachments = data.attachments || [];
  if (inbound && part === 'html' && data.html) return safeHtml(data.html);
  if (part) {
    const file = attachments[Number(part)];
    if (!file) throw new MailError('附件不存在。',404);
    const bytes = inbound ? file.content : Uint8Array.from(atob(file.content),c=>c.charCodeAt(0));
    return download(bytes,file.filename);
  }
  const files = attachments.map((f,i)=>({
    name:filename(f.filename),size:inbound ? f.content.byteLength : Math.floor(f.content.replace(/=+$/,'').length*3/4),
    url:url+'/'+(data.rawFallback?'raw':i)
  }));
  const reply = data.replyTo?.[0]?.address || data.from?.address;
  return json({...visibleStatus(row),attachments:files.length,files,text:data.text || '',rawFallback:!!data.rawFallback,
    reply_to:inbound?reply:row.recipient,html_url:inbound && data.html ? url+'/html' : null,
    raw_url:inbound ? url+'/raw' : null});
}

export async function handle(request,env,user,ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const get = request.method === 'GET';
  if (!get && (request.method !== 'POST' || request.headers.get('Origin') !== url.origin || request.headers.get('X-Mail-Request') !== '1'))
    throw new MailError('拒绝非本站请求。',403);
  if (!path.startsWith('/api/')) {
    const name = path === '/' ? '/index.html' : path;
    const types = {'/index.html':'text/html','/app.js':'text/javascript','/sending.js':'text/javascript','/language.js':'text/javascript','/style.css':'text/css','/mark.svg':'image/svg+xml'};
    if (!get || !Object.hasOwn(types,name)) throw new MailError('页面不存在。',404);
    return new Response(STATIC_FILES[name],{headers:{'Content-Type':types[name]+'; charset=utf-8'}});
  }
  if (get && path === '/api/config') return configuration(env,user);
  if (!get && path === '/api/forwarding') return forwarding(request,env);
  if (!get && ['/api/mailboxes','/api/mailboxes/remove','/api/mailboxes/resend-preview','/api/setup/routing','/api/setup/sending','/api/setup/key',
      '/api/setup/mx-preview','/api/setup/mx-backup','/api/setup/sending-preview','/api/setup/sending-backup'].includes(path))
    return manage(request,env,path,ctx);
  if (get && path === '/api/dns') return dnsCheck(url.searchParams.get('domain'),env,url.searchParams.get('compare')==='1');
  if (get && path === '/api/messages') return list(env,url.searchParams);
  if (!get && path === '/api/send') {
    const operation = send(request,env);
    ctx?.waitUntil(operation.catch(()=>{}));
    return operation;
  }
  const match = path.match(/^\/api\/messages\/([a-f0-9-]{36,64})(?:\/(raw|html|\d+))?$/);
  if (match && get) return detail(env,match[1],match[2]);
  if (!get && match && !match[2]) {
    const input = await (await bodyWithin(request,4096)).json().catch(()=>null);
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1)
      throw new MailError('参数无效。');
    if (input.confirmedSent === true) return confirmSent(env,match[1]);
    const field = Object.hasOwn(input,'unread') ? 'unread' : 'trashed';
    if (![0,1].includes(input[field])) throw new MailError('参数无效。');
    const rs = await env.DB.prepare('UPDATE messages SET '+field+'=? WHERE id=?').bind(input[field],match[1]).run();
    if (!rs.meta.changes) throw new MailError('未找到邮件。',404);
    return json({ok:true});
  }
  throw new MailError('接口不存在。',404);
}
