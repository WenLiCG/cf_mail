import { local } from './local.js';
const {mf} = await local(8796);
console.log('Local simulation only:',(await mf.ready).origin);
process.on('SIGINT',async()=>{await mf.dispose();process.exit(0)});
