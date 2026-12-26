// Local UI fixtures only. Restart to reset. No outbound requests or real mail.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { renderPage } from './template.js';

const host = '127.0.0.1:8798';
const files = new Map(Object.entries({
  '/index.html':'text/html', '/app.js':'text/javascript', '/sending.js':'text/javascript',
  '/style.css':'text/css', '/mark.svg':'image/svg+xml', '/language.js':'text/javascript'
}));
const domains = ['ready.test','keep.test','conflict.test','slow.test'];
const mailboxes = domains.map(domain=>({
  address:'hello@'+domain, send:'off', keySource:'none', routing:'exact', forwarding:false
}));
const mail = {id:'demo', folder:'inbox', sender:'sender@example.test', mailbox:'hello@keep.test',
  recipient:'hello@keep.test', subject:'本地回复测试', snippet:'模拟邮件', text:'仅用于测试回复流程。', created_at:Date.now()};

function records(domain) {
  const conflict = domain==='conflict.test' && mailboxes.find(b=>b.address==='hello@'+domain).send==='off';
  return [
    ['dkim','TXT','resend._domainkey','p='+'A'.repeat(180),conflict && 'p='+'B'.repeat(180)],
    ['rsend','CNAME','rsend','send.forge.rmta.net'],
    ['returnMx','MX','send','10 feedback-smtp.ap-northeast-1.amazonses.com',conflict && '10 feedback-smtp.us-east-1.amazonses.com'],
    ['spf','TXT','send','v=spf1 include:amazonses.com ~all']
  ].map(([key,type,label,after,old])=>({key,type,name:label+'.'+domain,before:old||after,after,action:old?'replace':'keep'}));
}

createServer(async (req,res)=>{
  res.setHeader('Cache-Control','no-store');
  const reply = (data,status=200)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(data));
  const fail = error=>reply({error},400);
  try {
    if (req.headers.host!==host) return fail('仅支持本机预览');
    const {pathname,searchParams} = new URL(req.url,'http://'+host);
    const file = pathname==='/' ? '/index.html' : pathname;
    if (req.method==='GET' && files.has(file)) {
      const content = await readFile(new URL('../public'+file,import.meta.url));
      return res.writeHead(200,{'Content-Type':files.get(file)+'; charset=utf-8'}).end(file==='/index.html' ? renderPage(content.toString()) : content);
    }
    if (pathname==='/api/config') return reply({user:'本地模拟',mailboxes,archived:[],auto:{cloudflare:true,resend:true,domains}});
    if (pathname==='/api/messages') {
      const address = searchParams.get('address');
      const inbox = searchParams.get('folder')==='inbox' && (!address || address===mail.mailbox);
      return reply({items:inbox?[mail]:[],unread:0,more:false});
    }
    if (pathname==='/api/messages/demo') return reply(mail);
    if (pathname==='/api/dns') {
      const domain = searchParams.get('domain');
      if (!domains.includes(domain)) return fail('未知模拟域名');
      const compare = searchParams.get('compare')==='1';
      const result = {mx:true,sources:{mx:'cloudflare'},resendCheck:compare?'matched':undefined};
      for (const row of records(domain)) {
        result[row.key] = !compare || row.action==='keep';
        result.sources[row.key] = result[row.key]?'cloudflare':'conflict';
      }
      return reply(result);
    }
    if (req.method!=='POST' || !pathname.startsWith('/api/setup/') || req.headers['x-mail-request']!=='1')
      return fail('本地预览不支持此操作');
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length>8192) return fail('请求过大');
    }
    const {address,writeDns,replaceDns,resumeId} = JSON.parse(body);
    const box = mailboxes.find(b=>b.address===address);
    if (!box) return fail('未知模拟邮箱');
    const domain = box.address.split('@')[1];
    console.log(pathname,domain,{writeDns:writeDns===true,replaceDns:!!replaceDns,resume:!!resumeId});
    if (pathname==='/api/setup/routing') return reply({routing:'exact',message:'精确地址规则已指向 g60-mail。'});
    if (pathname==='/api/setup/sending-preview') return reply({domain,rows:records(domain),fingerprint:'local-preview'});
    if (pathname!=='/api/setup/sending') return fail('未实现的模拟操作');
    const id = 'domain-'+domain.split('.')[0];
    if (resumeId && (resumeId!==id || writeDns || replaceDns)) return fail('续查参数有误');
    if (replaceDns && (domain!=='conflict.test' || replaceDns.domain!==domain ||
        replaceDns.fingerprint!=='local-preview' || !writeDns)) return fail('不允许覆盖此模拟记录');
    if (domain==='conflict.test' && box.send==='off' && !replaceDns) return fail('发信 DNS 有冲突，请在「发信」中预览。');
    if (domain==='slow.test' || (domain==='ready.test' && box.send==='off' && !resumeId))
      return reply({verified:false,resumeId:id,message:'Resend 尚未完成验证。'});
    box.send='resend';
    box.keySource='database';
    return reply({verified:true,message:'Resend 域名已验证，已保存仅限该域名发信的密钥。'});
  } catch {
    fail('无法读取本地模拟请求或页面');
  }
}).listen(8798,'127.0.0.1',()=>console.log('Local simulation only: http://'+host+'/'));
