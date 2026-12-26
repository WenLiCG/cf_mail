import { readFile } from 'node:fs/promises';

// Embed one exact Access origin in the bundle. Never trust a request's Host.
let host = 'mail.example.com';
try {
  const file = await readFile(new URL('../mail.local.json', import.meta.url), 'utf8');
  host = JSON.parse(file).hostname;
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
if (typeof host !== 'string' || host.length > 253 ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) {
  throw new Error('mail.local.json needs a lowercase hostname without protocol, port or path');
}
export const hostname = host;
