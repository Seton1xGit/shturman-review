import { createServer } from 'node:http';
import { connect, isIP } from 'node:net';
import { Resolver } from 'node:dns/promises';

const special = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['192.175.48.0', 24],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const ipv4Number = value => value.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);
export function isPublicIPv4(value) {
  if (typeof value !== 'string' || isIP(value) !== 4) return false;
  const number = ipv4Number(value);
  return !special.some(([base, bits]) => (number >>> (32 - bits)) === (ipv4Number(base) >>> (32 - bits)));
}

async function defaultResolve4(host, signal) {
  const resolver = new Resolver({ timeout: 1500, tries: 1 });
  const cancel = () => resolver.cancel(); signal.addEventListener('abort', cancel, { once: true });
  try { if (signal.aborted) throw Error('Cancelled'); return await resolver.resolve4(host); }
  finally { signal.removeEventListener('abort', cancel); }
}

export async function openEgressProxy({ allowedHosts, resolve4 = defaultResolve4, maxTunnels = 16, dnsTimeoutMs = 2000, desktop = false } = {}) {
  if (!Array.isArray(allowedHosts) || !allowedHosts.length || allowedHosts.length > 32 || allowedHosts.some(h => typeof h !== 'string' || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(h) || isIP(h)) || typeof resolve4 !== 'function' || !Number.isSafeInteger(maxTunnels) || maxTunnels < 1 || maxTunnels > 32 || !Number.isSafeInteger(dnsTimeoutMs) || dnsTimeoutMs < 50 || dnsTimeoutMs > 3000) throw Error('Invalid browser network configuration');
  if (typeof desktop !== 'boolean') throw Error('Invalid browser network configuration');
  const hosts = new Set(allowedHosts), tunnels = new Set(), sockets = new Set();
  let closed = false, closing, outboundAttempts = 0;
  const server = createServer({ maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 5000 }, (_req, res) => {
    res.writeHead(405, { 'Connection': 'close', 'Content-Length': '0' }); res.end();
  });
  const deny = (socket, status) => {
    if (!socket.destroyed) { socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); socket.destroySoon(); }
  };
  server.on('connection', socket => {
    sockets.add(socket); socket.on('error', () => {}); socket.once('close', () => sockets.delete(socket)); socket.setTimeout(10000, () => socket.destroy());
  });
  server.on('connect', async (req, client, head) => {
    const target = /^([a-z0-9.-]+):443$/.exec(req.url ?? '');
    if (closed || !target || !hosts.has(target[1]) || head.length > 65536) { deny(client, 403); return; }
    if (tunnels.size >= maxTunnels) { deny(client, 503); return; }
    const abort = new AbortController(); const record = { client, outbound: undefined, abort, timer: undefined };
    tunnels.add(record); client.pause();
    const clear = () => { abort.abort(); clearTimeout(record.timer); record.outbound?.destroy(); tunnels.delete(record); };
    client.once('close', clear);
    try {
      let timeout;
      const addresses = await Promise.race([
        Promise.resolve().then(() => resolve4(target[1], abort.signal)),
        new Promise((_, reject) => { timeout = setTimeout(() => { abort.abort(); reject(Error('DNS timeout')); }, dnsTimeoutMs); }),
      ]).finally(() => clearTimeout(timeout));
      if (closed || abort.signal.aborted || client.destroyed) { client.destroy(); return; }
      if (!Array.isArray(addresses) || addresses.length < 1 || addresses.length > 32 || addresses.some(ip => !isPublicIPv4(ip))) { deny(client, 403); return; }
      // The exact validated numeric address is dialled. No second DNS lookup.
      const address = addresses[0]; ++outboundAttempts;
      const outbound = connect({ host: address, port: 443, family: 4 }); record.outbound = outbound;
      record.timer = setTimeout(() => { client.destroy(); outbound.destroy(); }, 60000);
      outbound.setTimeout(10000, () => { client.destroy(); outbound.destroy(); });
      let established = false;
      const connectTimer = setTimeout(() => { if (!established) { deny(client, 502); outbound.destroy(); } }, 3000);
      outbound.once('connect', () => {
        clearTimeout(connectTimer);
        if (closed || client.destroyed || abort.signal.aborted || outbound.remoteAddress !== address) { client.destroy(); outbound.destroy(); return; }
        established = true; client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) outbound.write(head);
        client.pipe(outbound); outbound.pipe(client); client.resume();
      });
      outbound.on('error', () => { clearTimeout(connectTimer); if (established) client.destroy(); else deny(client, 502); });
      outbound.once('close', () => { clearTimeout(connectTimer); client.destroy(); });
    } catch { if (!closed && !client.destroyed) deny(client, 502); }
  });
  server.maxConnections = maxTunnels + 8; server.keepAliveTimeout = 1000;
  server.on('clientError', (_error, socket) => socket.destroy()); server.on('upgrade', (_req, socket) => socket.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(desktop ? 3113 : 0, desktop ? '0.0.0.0' : '127.0.0.1', resolve); });
  return {
    url: desktop ? 'http://browser:3113' : `http://127.0.0.1:${server.address().port}`,
    stats: () => ({ active: tunnels.size, outboundAttempts }),
    close() {
      if (closing) return closing; closed = true;
      for (const record of tunnels) { record.abort.abort(); clearTimeout(record.timer); record.outbound?.destroy(); record.client.destroy(); }
      for (const socket of sockets) socket.destroy();
      closing = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); return closing;
    },
  };
}
