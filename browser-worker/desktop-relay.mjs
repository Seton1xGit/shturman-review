import WebSocket, { WebSocketServer, createWebSocketStream } from 'ws';
import { desktopAddress } from './desktop-client.mjs';

export function desktopRelay(url) {
  const base=desktopAddress(url), websocket=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:8*1024*1024});
  return {
    async status(req,res) {
      const permission=req.headers['x-shturman-desktop'];
      if(req.method!=='POST' || typeof permission!=='string' || permission.length>4096 || req.headers['transfer-encoding'] || (req.headers['content-length'] && req.headers['content-length']!=='0')) {res.writeHead(403).end();return;}
      try {
        const reply=await fetch(base+'/status',{method:'POST',headers:{'x-shturman-desktop':permission},signal:AbortSignal.timeout(5000),redirect:'error'});
        const data=await reply.text();if(data.length>1024)throw Error('Rejected');
        res.writeHead(reply.status,{'Cache-Control':'no-store','Content-Type':'application/json'}).end(data);
      }catch{res.writeHead(503).end('{"error":"desktop_unavailable"}');}
    },
    upgrade(req,socket,head) {
      const permission=req.headers['x-shturman-desktop'];
      if(typeof permission!=='string' || permission.length>4096 || websocket.clients.size>=4){socket.destroy();return;}
      const upstream=new WebSocket(base.replace('http:','ws:')+'/view',{headers:{'x-shturman-desktop':permission},handshakeTimeout:5000,perMessageDeflate:false,maxPayload:8*1024*1024});
      socket.pause();
      socket.once('close',()=>upstream.terminate());upstream.once('error',()=>socket.destroy());
      upstream.once('open',()=>{
        if(socket.destroyed){upstream.terminate();return;}
        websocket.handleUpgrade(req,socket,head,ws=>{
          const local=createWebSocketStream(ws),remote=createWebSocketStream(upstream);
          const close=()=>{local.destroy();remote.destroy();};local.on('error',close);remote.on('error',close);local.once('close',close);remote.once('close',close);
          local.pipe(remote).pipe(local);socket.resume();
        });
      });
    },
    close(){for(const ws of websocket.clients)ws.terminate();websocket.close();},
  };
}
