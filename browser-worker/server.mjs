import { desktopRelay } from './desktop-relay.mjs';
import { createServer } from 'node:http';
import { BrowserRpcReplayGuard, sealBrowserRpcEpoch, sealBrowserRpcResponse } from '../src/server/integrations/browser-rpc-protocol.ts';

export function createBrowserServer({ key, executor, bodyTimeoutMs = 3000, desktopUrl }) {
  if (!executor || typeof executor.execute !== 'function' || typeof executor.close !== 'function' || !Number.isSafeInteger(bodyTimeoutMs) || bodyTimeoutMs < 100 || bodyTimeoutMs > 3000) throw Error('Invalid browser server configuration');
  const guard = new BrowserRpcReplayGuard(key);
  const desktop = desktopUrl ? desktopRelay(desktopUrl) : undefined;
  let active = 0;
  const server = createServer({ maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Type', 'application/json'); res.setHeader('X-Content-Type-Options', 'nosniff');
    const reject = status => { if (!res.writableEnded && !res.destroyed) { res.statusCode = status; res.setHeader('Connection', 'close'); res.end('{"error":"rejected"}'); } };
    if (++active > 8) { --active; reject(503); return; }
    try {
      if (req.method === 'GET' && /^\/epoch\?challenge=[0-9a-f-]{36}$/.test(req.url)) {
        res.end(JSON.stringify(sealBrowserRpcEpoch(req.url.slice('/epoch?challenge='.length), key))); return;
      }
      if (desktop && req.url === '/desktop/status') { await desktop.status(req,res); return; }
      if (req.method !== 'POST' || req.url !== '/rpc') { reject(404); return; }
      if (req.headers['content-type'] !== 'application/json') { reject(415); return; }
      const length = req.headers['content-length'];
      if (length && (!/^\d+$/.test(length) || Number(length) > 65536)) { reject(413); return; }
      const body = await new Promise((resolve, rejectBody) => {
        const chunks = []; let size = 0, finished = false;
        const done = (error, value) => {
          if (finished) return; finished = true; clearTimeout(timer);
          req.off('data', data); req.off('end', end); req.off('error', failed); req.off('aborted', failed);
          if (error) { req.pause(); rejectBody(error); } else resolve(value);
        };
        const data = chunk => { size += chunk.length; if (size > 65536) done(413); else chunks.push(chunk); };
        const end = () => done(null, Buffer.concat(chunks));
        const failed = () => done(409);
        const timer = setTimeout(() => done(408), bodyTimeoutMs);
        req.on('data', data); req.once('end', end); req.once('error', failed); req.once('aborted', failed);
      });
      const request = guard.accept(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
      const disconnected = () => { if (!res.writableFinished) void executor.cancel?.(request.binding).catch(() => {}); };
      res.once('close', disconnected);
      const result = await executor.execute(request);
      res.off('close', disconnected);
      const response = sealBrowserRpcResponse(request, result, key);
      res.end(JSON.stringify(response));
    } catch (error) { reject([408, 413].includes(error) ? error : 409); }
    finally { --active; }
  });
  server.maxConnections = 16; server.maxRequestsPerSocket = 32; server.keepAliveTimeout = 1000;
  server.on('upgrade', (req, socket, head) => { if(desktop && req.url === '/desktop/view') desktop.upgrade(req,socket,head); else socket.destroy(); }); server.on('connect', (_req, socket) => socket.destroy());
  server.on('clientError', (_error, socket) => socket.destroy());
  server.once('close', () => { desktop?.close(); void executor.close().catch(() => {}); });
  return server;
}
