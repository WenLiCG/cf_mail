import { readFile } from 'node:fs/promises';
import { Miniflare, Response, convertV4MiniflareOptions } from 'miniflare';

export async function local(port=0,{bindings={},outbound}={}) {
  const calls=[];
  const mf=new Miniflare(convertV4MiniflareOptions({
    compatibilityDate:'2026-12-16',host:'127.0.0.1',port,verbose:false,
    modules:[
      {type:'ESModule',path:'local.js',contents:
        "import worker,{respond} from './worker.js';export default { ...worker,fetch:(r,e,c)=>respond(r,e,'demo@example.com',c) }"},
      {type:'ESModule',path:'worker.js',contents:await readFile('dist/worker.js','utf8')},
    ],
    bindings:{RESEND_KEYS:JSON.stringify({'example.com':'local-only'}),FORWARDS:'{}',
      MAIL_SETUP:JSON.stringify({accountId:'a'.repeat(32),wrappingKey:btoa('x'.repeat(32)),domains:['*']}),...bindings},
    outboundService:async request=>{
      const custom=await outbound?.(request);
      if (custom) return custom;
      if (request.url === 'https://api.resend.com/emails') {
        const data=await request.json();
        calls.push({data,key:request.headers.get('Idempotency-Key')});
        if(data.subject==='rejected') return new Response('',{status:403});
        if(data.subject==='unknown') return new Response('',{status:503});
        return Response.json({id:'mock-id'});
      }
      return Response.json({Status:3});
    },
    d1Databases:['DB'],r2Buckets:['STORAGE']
  }));
  try {
    const db=await mf.getD1Database('DB');
    const bucket=await mf.getR2Bucket('STORAGE');
    for (const statement of (await readFile('schema.sql','utf8')).split(';')) {
      if(statement.trim()) await db.prepare(statement).run();
    }
    await db.prepare("INSERT INTO mailboxes VALUES ('hello@example.com',1)").run();
    const id=crypto.randomUUID();
    const eml = [
      'From: Demo <demo@example.org>', 'To: hello@example.com','Subject: Mail test','Message-ID: <original@example.org>',
      'MIME-Version: 1.0','Content-Type: multipart/mixed; boundary="test"','',
      '--test','Content-Type: text/plain; charset=utf-8','','这是一封本地演示邮件，用于验证收件、回复和附件下载。','',
      '--test','Content-Type: text/html; charset=utf-8','','<meta http-equiv="refresh" content="0;url=https://example.org"><a href="https://example.org">打开</a><p onclick="alert(1)">正文</p><script>bad()</script>',
      '--test','Content-Disposition: attachment; filename="demo.txt"','Content-Type: text/plain','','abc','--test--',''
    ].join('\r\n');
    await bucket.put('inbox/'+id,eml);
    await db.prepare("INSERT INTO messages(id,folder,mailbox,sender,recipient,subject,snippet,created_at,unread,attachments,status) VALUES(?,'inbox','hello@example.com','Demo <demo@example.org>','hello@example.com','邮件功能测试','这是一封本地演示邮件，用于验证收件、回复和附件下载。',?,1,1,'received')").bind(id,Date.now()).run();
    return {mf,id,calls,db,bucket};
  } catch (e) { await mf.dispose(); throw e; }
}
