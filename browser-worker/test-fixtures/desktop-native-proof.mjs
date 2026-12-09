// Synthetic local form only. The real manager, signed permissions, both gateways,
// noVNC, Xvfb, x11vnc and headed Chromium are exercised without provider credentials.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { createDesktopServer } from '../desktop-server.mjs';
import { createBrowserServer } from '../server.mjs';
import { desktopSigningKey,desktopPublicKey,signDesktopPermission } from '../desktop-capability.mjs';
import { createAppGateway } from '/app/scripts/app-gateway.mjs';

const signing=desktopSigningKey(randomBytes(32).toString('base64'));
const binding={owner:'native-fixture',attemptId:randomUUID(),connectionId:randomUUID(),connectionVersion:randomUUID(),clientId:'123',login:'fixture',expiresAt:Date.now()+600000};
const permission=purpose=>signDesktopPermission(signing,purpose,binding);
const manager=createDesktopServer({publicKey:desktopPublicKey(signing)});
await new Promise(resolve=>manager.server.listen(3112,'0.0.0.0',resolve));
const relay=createBrowserServer({key:randomBytes(32).toString('base64'),executor:{execute:async()=>{throw Error('Not used');},close:async()=>{}},desktopUrl:'http://desktop:3112'});
await new Promise(resolve=>relay.listen(3110,'127.0.0.1',resolve));
const started=await fetch('http://127.0.0.1:3112/start',{method:'POST',headers:{'x-shturman-desktop':permission('start')}});
if(!started.ok)throw Error('Native manager startup failed');const ready=await started.json();
const browser=await chromium.connect('ws://127.0.0.1:3112/browser',{headers:{'x-shturman-desktop':permission('browser')}});
const context=await browser.newContext({viewport:{width:1100,height:800},locale:'ru-RU',acceptDownloads:false}), remotePage=await context.newPage();
const cookie=randomBytes(32).toString('hex'),vendor='/app/novnc';let revoked=false,statusRequests=0,screenAuthorizations=0;
const app=createServer(async(req,res)=>{
 try {
  const url=new URL(req.url,'http://127.0.0.1:3115');res.setHeader('Cache-Control','no-store');
  if(url.pathname==='/api/connections/direct/browser') {
   if(req.method==='GET'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({configured:true,verificationAvailable:true,current:{id:binding.attemptId,status:'pending',expiresAt:new Date(binding.expiresAt).toISOString()},history:[]}));return;}
   let body='';for await(const chunk of req)body+=chunk;const command=JSON.parse(body);
   if(command.action!=='status' || command.attemptId!==binding.attemptId){res.writeHead(400).end();return;}
   statusRequests++;res.setHeader('Content-Type','application/json');res.end(JSON.stringify({attemptId:binding.attemptId,state:'pending',manualInputAvailable:true,verificationAvailable:true,identityVerificationAvailable:false}));return;
  }
  if(url.pathname==='/fixture-metrics') {res.setHeader('Content-Type','application/json');res.end(JSON.stringify({statusRequests,screenAuthorizations}));return;}
  if(process.env.DESKTOP_REACT_UI && ['/react/entry.js','/react/entry.css'].includes(url.pathname)){res.setHeader('Content-Type',url.pathname.endsWith('.css')?'text/css':'application/javascript');res.end(await readFile('/app/react-proof/'+url.pathname.slice(7)));return;}
  if(url.pathname==='/api/connections/direct/browser/desktop-auth') {
   screenAuthorizations++;
   let body='';for await(const chunk of req)body+=chunk;
   if(revoked || req.headers.origin!=='http://127.0.0.1:3115' || req.headers.cookie!=='fixture='+cookie || JSON.parse(body).attemptId!==binding.attemptId){res.writeHead(403).end();return;}
   res.setHeader('Content-Type','application/json');res.end(JSON.stringify({...ready,token:permission('view')}));return;
  }
  if(url.pathname==='/fixture') {res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><meta charset="utf-8"><style>body{font:24px Arial;padding:60px}input{display:block;width:380px;padding:12px;margin:20px 0}button{padding:16px}</style><h1>Проверка настоящего браузера</h1><label>Телефон<input id="phone"></label><label>Сообщение<input id="message"></label><form onsubmit="event.preventDefault();document.querySelector(\'#result\').textContent=\'Форма отправлена\';window.submissions=(window.submissions||0)+1"><button>Продолжить</button></form><p id="result"></p>');return;}
  if(url.pathname==='/state') {res.setHeader('Content-Type','application/json');res.end(JSON.stringify(await remotePage.evaluate(()=>({phone:document.querySelector('#phone').value,message:document.querySelector('#message').value,result:document.querySelector('#result').textContent,submissions:window.submissions||0,geometry:['#phone','#message','button'].map(selector=>{const r=document.querySelector(selector).getBoundingClientRect();return{selector,x:screenX+(outerWidth-innerWidth)/2+r.x+r.width/2,y:screenY+(outerHeight-innerHeight)+r.y+r.height/2};})}))));return;}
  if(url.pathname==='/diagnostic') {await context.grantPermissions(['clipboard-read']);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(await remotePage.evaluate(async()=>({events:window.fixtureKeys,clipboard:await navigator.clipboard.readText()}))));return;}
  if(url.pathname==='/revoke') {revoked=true;res.end('revoked');return;}
  if(url.pathname==='/') {
   res.setHeader('Content-Type','text/html; charset=utf-8');res.setHeader('Set-Cookie','fixture='+cookie+'; HttpOnly; SameSite=Strict; Path=/');
   if(process.env.DESKTOP_REACT_UI){res.end('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/react/entry.css"><div id="root"></div><script type="module" src="/react/entry.js"></script>');return;}
   res.end(`<!doctype html><meta charset="utf-8"><style>body{margin:0;font:16px Arial}#screen{height:92vh;background:#222}#state{padding:8px}</style><div id="state">Соединяем настоящий браузер…</div><div id="screen"></div><script type="module">import RFB from '/novnc/core/rfb.js';const rfb=new RFB(document.querySelector('#screen'),location.origin.replace('http','ws')+'/api/connections/direct/browser/desktop-stream?attemptId=${binding.attemptId}',{credentials:{password:${JSON.stringify(ready.password)}}});rfb.scaleViewport=true;rfb.resizeSession=false;rfb.addEventListener('connect',()=>{document.querySelector('#state').textContent='Настоящий браузер подключён';window.fixtureRfb=rfb});rfb.addEventListener('disconnect',()=>document.querySelector('#state').textContent='Соединение закрыто');</script>`);return;
  }
  if(url.pathname.startsWith('/novnc/')) {const file=resolve(vendor,decodeURIComponent(url.pathname.slice(7)));if(!file.startsWith(vendor+'/'))throw Error('Invalid path');res.setHeader('Content-Type',extname(file)==='.js'?'application/javascript':'application/octet-stream');res.end(await readFile(file));return;}
  res.writeHead(404).end();
 }catch{res.writeHead(500).end('Synthetic fixture failed');}
});
await new Promise(resolve=>app.listen(3114,'127.0.0.1',resolve));
const gateway=createAppGateway({appUrl:'http://127.0.0.1:3115',nextUrl:'http://127.0.0.1:3114',browserUrl:'http://127.0.0.1:3110',recheckMs:500});
await new Promise(resolve=>gateway.server.listen(3115,'0.0.0.0',resolve));
await remotePage.goto('http://127.0.0.1:3114/fixture');
await remotePage.evaluate(()=>{window.fixtureKeys=[];document.addEventListener('keydown',e=>window.fixtureKeys.push({key:e.key,code:e.code,ctrl:e.ctrlKey,alt:e.altKey,shift:e.shiftKey}));});
let stopping=false;
async function stop() {
 if(stopping)return;stopping=true;
 await gateway.close();await browser.close();await manager.close();
 await new Promise(resolve=>relay.close(resolve));app.closeAllConnections();await new Promise(resolve=>app.close(resolve));
 console.log('native_desktop_all_processes_closed');
}
process.on('SIGTERM',()=>void stop().then(()=>process.exit(0),()=>process.exit(1)));
console.log('managed_native_desktop_ready');
