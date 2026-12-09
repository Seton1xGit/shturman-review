import { createServer, request as httpRequest } from 'node:http';
import WebSocket, { WebSocketServer, createWebSocketStream } from 'ws';

const streamPath='/api/connections/direct/browser/desktop-stream';
export function createAppGateway({appUrl,nextUrl,browserUrl,fetchImpl=fetch,recheckMs=15000}) {
  const origin=new URL(appUrl).origin, backend=new URL(nextUrl), browser=browserUrl?new URL(browserUrl):undefined;
  if(backend.hostname!=='127.0.0.1' || backend.protocol!=='http:' || backend.username || backend.password || (browser && (browser.protocol!=='http:' || browser.username || browser.password || browser.search || browser.hash)))throw Error('Invalid gateway configuration');
  const websocket=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:1024*1024});
  const server=createServer({maxHeaderSize:16384},(req,res)=>{
    const proxy=httpRequest({hostname:backend.hostname,port:backend.port,path:req.url,method:req.method,headers:req.headers},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});
    proxy.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});req.once('aborted',()=>proxy.destroy());res.once('close',()=>proxy.destroy());req.pipe(proxy);
  });
  server.on('upgrade',(req,socket,head)=>{
    let id;
    try {const url=new URL(req.url,origin);id=url.searchParams.get('attemptId');
      if(!browser || req.headers.origin!==origin || url.pathname!==streamPath || url.searchParams.size!==1 || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id??'') || websocket.clients.size>=4)throw Error('Rejected');
    }catch{socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return;}
    socket.pause();let upstream,ended=false,timer,expiryTimer,checking=false;
    const abort=new AbortController();
    const close=()=>{if(ended)return;ended=true;abort.abort();clearInterval(timer);clearTimeout(expiryTimer);upstream?.terminate();socket.destroy();};
    socket.once('error',close);socket.once('close',close);
    const authorize=async()=>{
      const response=await fetchImpl(new URL('/api/connections/direct/browser/desktop-auth',backend),{method:'POST',headers:{'Content-Type':'application/json',Origin:origin,Cookie:req.headers.cookie??''},body:JSON.stringify({attemptId:id}),redirect:'error',signal:AbortSignal.any([abort.signal,AbortSignal.timeout(8000)])});
      if(!response.ok)throw Error('Rejected');
      const text=await response.text();if(text.length>8192)throw Error('Rejected');const value=JSON.parse(text);
      if(typeof value.token!=='string' || value.token.length>4096 || !Number.isSafeInteger(value.expiresAt) || value.expiresAt<=Date.now() || value.expiresAt>Date.now()+600000)throw Error('Rejected');
      return value;
    };
    void authorize().then(auth=>{
      if(ended)return;
      upstream=new WebSocket(new URL('/desktop/view',browser).href.replace('http:','ws:'),{headers:{'x-shturman-desktop':auth.token},handshakeTimeout:5000,perMessageDeflate:false,maxPayload:8*1024*1024});
      upstream.once('error',close);upstream.once('close',close);
      upstream.once('open',()=>{
        if(ended)return;
        websocket.handleUpgrade(req,socket,head,ws=>{
          const local=createWebSocketStream(ws),remote=createWebSocketStream(upstream);
          local.on('error',close);remote.on('error',close);local.once('close',close);remote.once('close',close);
          local.pipe(remote).pipe(local);socket.resume();
          // A live stream is reauthorized against the current login and connection.
          // Credentials and frame content never enter logs or URL parameters.
          timer=setInterval(()=>{
            if(checking || ended)return;checking=true;
            void authorize().then(()=>{checking=false;},close);
          },recheckMs);timer.unref();
          expiryTimer=setTimeout(close,Math.max(1,auth.expiresAt-Date.now()));expiryTimer.unref();
        });
      });
    }).catch(close);
  });
  server.on('clientError',(_error,socket)=>socket.destroy());server.on('connect',(_req,socket)=>socket.destroy());
  return {server,close:async()=>{for(const ws of websocket.clients)ws.terminate();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));websocket.close();}};
}
