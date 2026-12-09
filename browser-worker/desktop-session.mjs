import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createConnection } from 'node:net';
import { chromium } from 'playwright';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const part = value => { const data = Buffer.isBuffer(value) ? value : Buffer.from(value), size = Buffer.alloc(2);size.writeUInt16BE(data.length);return Buffer.concat([size,data]); };
async function waitFor(check, healthy) {
  const end=Date.now()+10000;
  while(Date.now()<end) { if(!healthy())throw Error('Desktop process stopped');if(await check())return;await delay(50); }
  throw Error('Desktop startup timeout');
}
async function stopChild(child) {
  if(child.exitCode!==null || child.signalCode!==null)return;
  const exited=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');
  await Promise.race([exited,delay(1500)]);
  if(child.exitCode===null && child.signalCode===null) {child.kill('SIGKILL');await Promise.race([exited,delay(1500)]);}
  if(child.exitCode===null && child.signalCode===null)throw Error('Desktop process did not stop');
}
// Only this temporary home and a public verification key are visible to the desktop.
// No application environment, OAuth tokens, database URL or signing key is inherited.
export async function createDesktopSession({ onFailure = () => {} } = {}) {
  const root=await mkdtemp(join(tmpdir(),'shturman-desktop-')), children=[];
  let browserServer, closed=false, closing;
  const env={PATH:process.env.PATH,HOME:root,TMPDIR:root,XDG_CACHE_HOME:join(root,'cache'),XDG_CONFIG_HOME:join(root,'config'),DISPLAY:':91',XAUTHORITY:join(root,'Xauthority'),LANG:'C.UTF-8',X11VNC_AVOID_WINDOWS:'never'};
  const child=(command,args)=>{
    const process=spawn(command,args,{env,stdio:'ignore'});children.push(process);
    process.on('error',()=>{if(!closed)onFailure();});
    return process;
  };
  const once=async(command,args)=>{
    const process=child(command,args);
    const exit=await new Promise((resolve,reject)=>{process.once('error',reject);process.once('exit',resolve);});
    if(exit!==0)throw Error('Desktop setup failed');
  };
  const close=()=>closing??=(async()=>{
    closed=true;let failed=false;
    if(browserServer) {
      await Promise.race([browserServer.close().catch(()=>{}),delay(3000)]);
      if(browserServer.process().exitCode===null && browserServer.process().signalCode===null)await browserServer.kill().catch(()=>{failed=true;});
    }
    for(const process of children.reverse())await stopChild(process).catch(()=>{failed=true;});
    if(failed)throw Error('Desktop cleanup failed');
    await rm(root,{recursive:true,force:true});
  })();
  try {
    await writeFile(env.XAUTHORITY,Buffer.concat([Buffer.from([255,255]),part(''),part('91'),part('MIT-MAGIC-COOKIE-1'),part(randomBytes(16))]),{mode:0o600});
    await mkdir('/tmp/.X11-unix',{recursive:true,mode:0o1777});
    const display=child('Xvfb',[':91','-screen','0','1120x900x24','-nolisten','tcp','-auth',env.XAUTHORITY,'-noreset']);
    await waitFor(()=>stat('/tmp/.X11-unix/X91').then(()=>true,()=>false),()=>display.exitCode===null && !closed);
    await once('setxkbmap',['-layout','us,ru','-option','grp:alt_shift_toggle']);
    const password=randomBytes(8).toString('hex').slice(0,8), passwordFile=join(root,'vnc-password');
    await once('x11vnc',['-storepasswd',password,passwordFile]);
    const vnc=child('x11vnc',['-display',':91','-auth',env.XAUTHORITY,'-rfbport','5900','-localhost','-rfbauth',passwordFile,'-forever','-shared','-noremote','-nolookup','-quiet','-noxkb','-seldir','recv','-noprimary','-noclipboard']);
    await waitFor(()=>new Promise(resolve=>{const socket=createConnection({host:'127.0.0.1',port:5900});socket.once('connect',()=>{socket.destroy();resolve(true);});socket.once('error',()=>resolve(false));}),()=>vnc.exitCode===null && !closed);
    browserServer=await chromium.launchServer({headless:false,chromiumSandbox:true,env,args:['--window-position=0,0','--disable-gpu','--disable-quic','--force-webrtc-ip-handling-policy=disable_non_proxied_udp']});
    for(const process of [display,vnc,browserServer.process()])process.once('exit',()=>{if(!closed)onFailure();});
    if(closed)throw Error('Desktop was cancelled');
    return { password, browserEndpoint:browserServer.wsEndpoint(), vncPort:5900, close };
  } catch(error) {await close();throw error;}
}
