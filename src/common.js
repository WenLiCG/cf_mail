export class MailError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function address(value) {
  const input = String(value ?? '').trim().toLowerCase();
  if (input.length > 254 || input.includes('..') ||
      !/^[a-z0-9_+%'-](?:[a-z0-9._+%'-]{0,62}[a-z0-9_+%'-])?@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(input)) {
    throw new MailError('请检查邮箱地址，多个收件人之间用逗号分隔。');
  }
  return input;
}

export function domainSecret(domain) {
  // Dots and hyphens must not collide in binding names.
  return 'RESEND_' + domain.toUpperCase().replaceAll('-', '__').replaceAll('.', '_');
}
export function boundKeys(env, domain) {
  const keys = JSON.parse(env.RESEND_KEYS || '{}');
  return [env[domainSecret(domain)],keys[domain]].filter(Boolean);
}
export function keyFor(env, from) {
  return boundKeys(env,from.split('@')[1])[0];
}
export function provider(env, from, credential=keyFor(env,from)) {
  if (credential) return 'resend';
  return env.EMAIL && JSON.parse(env.CF_MAIL_DOMAINS || '[]').includes(from.split('@')[1]) ? 'verified_only' : 'off';
}

export function filename(name) {
  return (name || 'attachment').replace(/[\x00-\x1f\x7f\\/:*?"<>|\u202a-\u202e\u2066-\u2069]/g,'_').slice(0,180);
}
export const json = data => Response.json(data);

export async function bodyWithin(request, max) {
  const fail = () => { throw new MailError('请求过大，请检查附件大小。',413); };
  if (Number(request.headers.get('content-length')) > max) fail();
  if (!request.body) throw new MailError('缺少表单数据。');
  let size = 0;
  const bounded = request.body.pipeThrough(new TransformStream({
    transform(chunk, ctrl) {
      size += chunk.byteLength;
      if (size > max) fail();
      ctrl.enqueue(chunk);
    }
  }));
  return new Response(bounded, {headers:{'Content-Type':request.headers.get('content-type') || ''}});
}
