import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import WebSocket, { WebSocketServer, createWebSocketStream } from 'ws';
import { DesktopPermissionGuard, desktopBindingKey } from './desktop-capability.mjs';
import { createDesktopSession } from './desktop-session.mjs';

export function createDesktopServer({ publicKey, createSession=createDesktopSession, now=Date.now }) {
  const guard=new DesktopPermissionGuard(publicKey), streams=new Set();
  const websocket=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:8*1024*1024});
  let active, poisoned=false, closing;
  const stop=async()=>{
    const record=active;if(!record)return;
    if(record.closing)return record.closing;
    record.closing=(async()=>{
      clearTimeout(record.timer);
      for(const stream of streams)stream.destroy();streams.clear();
      try {const session=await record.starting;await session.close();}
      catch {poisoned=true;throw Error('Desktop unavailable');}
      finally {if(active===record)active=undefined;}
    })();return record.closing;
  };
  const start=async binding=>{
    if(poisoned)throw Error('Desktop unavailable');
    const key=desktopBindingKey(binding);
    if(active) {
      if(active.key!==key || active.closing || active.binding.expiresAt<=now())throw Error('Desktop busy');
      await active.starting;return;
    }
    const record={binding,key};active=record;
    record.starting=Promise.resolve().then(()=>createSession({onFailure:()=>{poisoned=true;void stop().catch(()=>{});}}));
    record.timer=setTimeout(()=>void stop().catch(()=>{}),Math.max(1,binding.expiresAt-now()));record.timer.unref();
    try {record.session=await record.starting;if(record.closing || binding.expiresAt<=now())throw Error('Desktop expired');}
    catch(error) {await stop().catch(()=>{});throw error;}
  };
  const authorize=(req,purpose)=>{
    const b=guard.accept(req.headers['x-shturman-desktop'],purpose,now());
    if(purpose==='stop') { if(active && active.key!==desktopBindingKey(b))throw Error('Desktop not active');return b; }
    if(purpose!=='start' && (!active || active.closing || active.key!==desktopBindingKey(b) || active.binding.expiresAt<=now() || poisoned))throw Error('Desktop not active');
    return b;
  };
  const server=createServer({maxHeaderSize:8192,requestTimeout:5000,headersTimeout:5000},async(req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json');res.setHeader('Connection','close');
    try {
      if(req.method==='GET' && req.url==='/health') {res.writeHead(poisoned?503:200).end('{"ready":'+!poisoned+'}');return;}
      if(req.method!=='POST' || !['/start','/stop','/status'].includes(req.url) || (req.headers['content-length'] && req.headers['content-length']!=='0') || req.headers['transfer-encoding'])throw Error('Rejected');
      const purpose=req.url.slice(1), binding=authorize(req,purpose);
      if(purpose==='start')await start(binding);
      else if(purpose==='stop') {await stop();res.end('{"stopped":true}');return;}
      if(!active?.session || active.closing || active.binding.expiresAt<=now())throw Error('Rejected');
      res.end(JSON.stringify({ready:true,password:active.session.password,expiresAt:active.binding.expiresAt}));
    }catch{res.writeHead(409).end('{"error":"desktop_unavailable"}');}
  });
  server.on('upgrade',(req,socket,head)=>{
    try {
      const purpose=req.url==='/browser'?'browser':req.url==='/view'?'view':undefined;
      if(!purpose || streams.size>=8)throw Error('Rejected');
      authorize(req,purpose);const record=active;if(!record.session)throw Error('Rejected');
      websocket.handleUpgrade(req,socket,head,ws=>{
        const stream=createWebSocketStream(ws);streams.add(stream);
        const upstream=purpose==='view'?createConnection({host:'127.0.0.1',port:record.session.vncPort}):createWebSocketStream(new WebSocket(record.session.browserEndpoint,{perMessageDeflate:false,maxPayload:8*1024*1024}));
        const remove=()=>{streams.delete(stream);stream.destroy();upstream.destroy();};
        stream.on('error',remove);stream.once('close',remove);upstream.on('error',remove);upstream.once('close',remove);
        stream.pipe(upstream).pipe(stream);
      });
    }catch{socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');}
  });
  server.on('clientError',(_error,socket)=>socket.destroy());server.on('connect',(_req,socket)=>socket.destroy());
  server.maxConnections=16;server.keepAliveTimeout=1000;
  return {server,close:()=>closing??=(async()=>{await stop();for(const ws of websocket.clients)ws.terminate();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));websocket.close();})()};
}
