import { spawn } from 'node:child_process';
import { createAppGateway } from './app-gateway.mjs';

const port=Number(process.env.PORT??3000);
if(!Number.isSafeInteger(port) || port<1024 || port>65535 || port===3001)throw Error('Invalid application port');
const child=spawn(process.execPath,['server.js'],{env:{...process.env,PORT:'3001',HOSTNAME:'127.0.0.1'},stdio:'inherit'});
const gateway=createAppGateway({appUrl:process.env.APP_URL,nextUrl:'http://127.0.0.1:3001',browserUrl:process.env.BROWSER_DESKTOP_ENABLED==='true'?process.env.BROWSER_RPC_URL:undefined});
let stopping=false;
async function stop() {if(stopping)return;stopping=true;await gateway.close();child.kill('SIGTERM');setTimeout(()=>process.exit(1),5000).unref();}
child.once('exit',code=>{if(!stopping)void gateway.close().finally(()=>process.exit(code??1));else process.exit(code??0);});
child.once('error',()=>void stop());
process.on('SIGTERM',()=>void stop());process.on('SIGINT',()=>void stop());
gateway.server.listen(port,'0.0.0.0');
