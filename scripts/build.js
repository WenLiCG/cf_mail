import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { hostname } from './host.js';
import { renderPage } from './template.js';

const pages = {};
for (const name of ['index.html','app.js','sending.js','language.js','style.css','mark.svg']) {
  pages['/' + name] = await readFile('public/' + name,'utf8');
}
pages['/index.html'] = renderPage(pages['/index.html']);
const notices = await Promise.all([
  'node_modules/jose/LICENSE.md', 'node_modules/postal-mime/LICENSE.txt'
].map(file=>readFile(file,'utf8')));
await build({
  entryPoints: ['src/worker.js'], bundle: true, format: 'esm', target:'es2022',
  outfile:'dist/worker.js', minify:true, legalComments:'inline',
  define: { STATIC_FILES: JSON.stringify(pages), MAIL_ORIGIN: JSON.stringify('https://' + hostname) },
  banner:{js:'/*!\n'+notices.join('\n')+'\n*/'},
  logLevel: 'info'
});
