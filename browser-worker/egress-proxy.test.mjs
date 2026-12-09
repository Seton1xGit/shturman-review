import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { isPublicIPv4, openEgressProxy } from './egress-proxy.mjs';

for (const ip of ['0.0.0.0', '0.1.2.3', '10.1.2.3', '100.64.0.1', '100.127.255.255', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.9', '192.0.2.1', '192.31.196.1', '192.52.193.1', '192.88.99.1', '192.168.1.1', '192.175.48.1', '198.18.0.1', '198.19.255.255', '198.51.100.1', '203.0.113.1', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255', '::1', '::ffff:127.0.0.1', '127.1', '0177.0.0.1', '2130706433', '127.0.0.1.', '', null]) {
  test(`reject non-public or non-canonical IPv4 ${String(ip)}`, () => assert.equal(isPublicIPv4(ip), false));
}
for (const ip of ['5.255.255.5', '77.88.55.55', '87.250.250.242', '93.184.215.14', '100.63.255.255', '100.128.0.0', '172.15.255.255', '172.32.0.0', '198.17.255.255', '198.20.0.0']) {
  test(`accept ordinary public IPv4 ${ip}`, () => assert.equal(isPublicIPv4(ip), true));
}

function send(url, target, method = 'CONNECT') {
  return new Promise((resolve, reject) => {
    const u = new URL(url); const socket = connect({ host: u.hostname, port: Number(u.port) }); let response = '';
    socket.setTimeout(2000, () => { socket.destroy(); reject(Error('Proxy response timeout')); });
    socket.once('connect', () => socket.write(`${method} ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    socket.on('data', data => { response += data.toString('utf8'); });
    socket.once('error', reject); socket.once('close', () => resolve(response.split('\r\n')[0]));
  });
}

test('a private DNS answer never reaches a real listening peer; control proves peer is reachable', async t => {
  let contacts = 0, resolutions = 0;
  const peer = createServer(socket => { ++contacts; socket.end(); }); await new Promise(resolve => peer.listen(443, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => peer.close(resolve)));
  await new Promise((resolve, reject) => { const socket = connect(443, '127.0.0.1'); socket.once('error', reject); socket.once('close', resolve); }); assert.equal(contacts, 1);
  const proxy = await openEgressProxy({ allowedHosts: ['allowed.test'], resolve4: async () => { ++resolutions; return ['127.0.0.1']; } }); t.after(() => proxy.close());
  assert.match(await send(proxy.url, 'allowed.test:443'), /^HTTP\/1.1 403/); await sleep(20);
  assert.equal(contacts, 1); assert.equal(resolutions, 1); assert.equal(proxy.stats().outboundAttempts, 0);
});

test('invalid names, credentials, numeric hosts and ports are refused before DNS', async t => {
  let resolutions = 0; const proxy = await openEgressProxy({ allowedHosts: ['allowed.test'], resolve4: async () => { ++resolutions; return ['127.0.0.1']; } }); t.after(() => proxy.close());
  for (const target of ['other.test:443', 'allowed.test:80', 'allowed.test:444', 'user@allowed.test:443', 'allowed.test.:443', '127.0.0.1:443', '[::1]:443', 'allowed.test:443/path']) assert.match(await send(proxy.url, target), /^HTTP\/1.1 403/);
  assert.match(await send(proxy.url, 'http://allowed.test/', 'GET'), /^HTTP\/1.1 405/); assert.equal(resolutions, 0);
});

test('every DNS answer is checked, including mixed or malformed answers', async t => {
  for (const answer of [['77.88.55.55', '127.0.0.1'], [], ['::1'], ['not-an-ip'], null, '77.88.55.55']) {
    const proxy = await openEgressProxy({ allowedHosts: ['allowed.test'], resolve4: async () => answer });
    try { assert.match(await send(proxy.url, 'allowed.test:443'), /^HTTP\/1.1 403/); assert.equal(proxy.stats().outboundAttempts, 0); } finally { await proxy.close(); }
  }
  t.diagnostic('Only DNS input is supplied; actual TCP peer denial is verified separately');
});

test('DNS time and simultaneous requests are bounded and close releases pending requests', async () => {
  let started; const began = new Promise(resolve => { started = resolve; });
  const proxy = await openEgressProxy({ allowedHosts: ['allowed.test'], maxTunnels: 1, dnsTimeoutMs: 200, resolve4: () => { started(); return new Promise(() => {}); } });
  try {
    const first = send(proxy.url, 'allowed.test:443'); await began;
    assert.match(await send(proxy.url, 'allowed.test:443'), /^HTTP\/1.1 503/);
    assert.match(await first, /^HTTP\/1.1 502/); assert.equal(proxy.stats().outboundAttempts, 0);
  } finally { await proxy.close(); }
  assert.equal(proxy.stats().active, 0);
});

test('closing rejects pending DNS before a late answer can dial', async () => {
  let finishDns, began;
  const started = new Promise(resolve => { began = resolve; });
  const proxy = await openEgressProxy({ allowedHosts: ['allowed.test'], resolve4: () => new Promise(resolve => { finishDns = resolve; began(); }) });
  const pending = send(proxy.url, 'allowed.test:443');
  await started; await proxy.close(); finishDns(['77.88.55.55']);
  assert.doesNotMatch(await pending, /^HTTP\/1.1 200/);
  await sleep(20); assert.equal(proxy.stats().active, 0); assert.equal(proxy.stats().outboundAttempts, 0);
});
