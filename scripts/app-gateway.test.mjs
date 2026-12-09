import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { createAppGateway } from './app-gateway.mjs';

async function fixture(t,{expiry=Date.now()+60000}={}) {
 let allowed=true,checks=0,opens=0,lastHeaders,lastUrl;
 const next=createServer(async(req,res)=>{
  if(req.url==='/api/connections/direct/browser/desktop-auth') {
   checks++;assert.equal(req.headers.origin,'https://shturman.test');
   if(!allowed || req.headers.cookie!=='session=fixture'){res.writeHead(401).end();return;}
   let body='';for await(const chunk of req)body+=chunk;assert.ok(JSON.parse(body).attemptId);
   res.setHeader('Content-Type','application/json');res.end(JSON.stringify({token:'fixture-signed-view',expiresAt:expiry}));return;
  }
  let body='';for await(const chunk of req)body+=chunk;res.writeHead(201,{'Content-Type':'application/json','Set-Cookie':'result=fixture'}).end(JSON.stringify({path:req.url,method:req.method,body,cookie:req.headers.cookie}));
 });
 await new Promise(resolve=>next.listen(0,'127.0.0.1',resolve));
 const remote=createServer(),wss=new WebSocketServer({server:remote});
 wss.on('connection',(ws,req)=>{opens++;lastHeaders=req.headers;lastUrl=req.url;ws.on('message',data=>ws.send(data));});
 await new Promise(resolve=>remote.listen(0,'127.0.0.1',resolve));
 const gateway=createAppGateway({appUrl:'https://shturman.test',nextUrl:'http://127.0.0.1:'+next.address().port,browserUrl:'http://127.0.0.1:'+remote.address().port,recheckMs:30});
 await new Promise(resolve=>gateway.server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await gateway.close();for(const ws of wss.clients)ws.terminate();await new Promise(resolve=>remote.close(resolve));wss.close();next.closeAllConnections();await new Promise(resolve=>next.close(resolve));});
 const base='http://127.0.0.1:'+gateway.server.address().port;
 const connect=({origin='https://shturman.test',cookie='session=fixture',path='/api/connections/direct/browser/desktop-stream?attemptId='+randomUUID()}={})=>new WebSocket(base.replace('http','ws')+path,{origin,headers:{Cookie:cookie}});
 return{base,connect,revoke:()=>{allowed=false;},counts:()=>({checks,opens,lastHeaders,lastUrl})};
}
const opened=ws=>new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
test('ordinary HTTP bodies, cookies and responses pass unchanged',async t=>{const f=await fixture(t),r=await fetch(f.base+'/fixture?one=two',{method:'POST',headers:{Cookie:'original=fixture'},body:'payload'});assert.equal(r.status,201);assert.equal(r.headers.get('set-cookie'),'result=fixture');assert.deepEqual(await r.json(),{path:'/fixture?one=two',method:'POST',body:'payload',cookie:'original=fixture'});});
for(const options of [{origin:'https://foreign.test'},{path:'/other'},{path:'/api/connections/direct/browser/desktop-stream?attemptId=invalid'},{path:'/api/connections/direct/browser/desktop-stream?attemptId='+randomUUID()+'&extra=1'}])test('invalid socket rejected before authorization '+JSON.stringify(options),async t=>{const f=await fixture(t),ws=f.connect(options);await assert.rejects(opened(ws));assert.equal(f.counts().checks,0);assert.equal(f.counts().opens,0);});
test('missing login cookie cannot open the remote stream',async t=>{const f=await fixture(t),ws=f.connect({cookie:''});await assert.rejects(opened(ws));assert.equal(f.counts().opens,0);});
test('authorized bytes pass while application cookies stay at the gateway',async t=>{const f=await fixture(t),ws=f.connect();await opened(ws);const received=new Promise(resolve=>ws.once('message',resolve));ws.send(Buffer.from('native-fixture'));assert.equal((await received).toString(),'native-fixture');assert.equal(f.counts().lastHeaders.cookie,undefined);assert.equal(f.counts().lastHeaders['x-shturman-desktop'],'fixture-signed-view');assert.equal(f.counts().lastUrl,'/desktop/view');ws.close();});
test('revoking the application login closes an already open stream',async t=>{const f=await fixture(t),ws=f.connect();await opened(ws);const closed=new Promise(resolve=>ws.once('close',resolve));f.revoke();await closed;assert.ok(f.counts().checks>=2);assert.equal(ws.readyState,WebSocket.CLOSED);});
test('attempt expiry closes an already open stream',async t=>{const f=await fixture(t,{expiry:Date.now()+200}),ws=f.connect();await opened(ws);await new Promise(resolve=>ws.once('close',resolve));assert.equal(ws.readyState,WebSocket.CLOSED);});
