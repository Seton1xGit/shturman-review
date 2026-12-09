import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { createBrowserServer } from './server.mjs';
import { openBrowserRpcEpoch, openBrowserRpcResponse, sealBrowserRpcRequest } from '../src/server/integrations/browser-rpc-protocol.ts';

const key = randomBytes(32).toString('base64');
async function setup(t, overrides = {}) {
  const calls = []; const executor = { execute: async r => { calls.push(r); return { ok: true, value: { state: 'pending' } }; }, close: async () => {} };
  const server = createBrowserServer({ key, executor, ...overrides }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}`; const challenge = randomUUID();
  const epochResponse = await fetch(url + '/epoch?challenge=' + challenge); const epoch = openBrowserRpcEpoch(await epochResponse.json(), challenge, key);
  const binding = { owner: randomUUID(), attemptId: randomUUID(), connectionId: randomUUID(), connectionVersion: randomUUID(), clientId: '123', login: 'example', expiresAt: Date.now() + 30000 };
  const wire = sealBrowserRpcRequest(binding, { action: 'start' }, key, Date.now(), epoch);
  const send = body => fetch(url + '/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { calls, server, url, send, wire };
}
test('actual HTTP authenticates one command and refuses its replay without invoking executor again', async t => {
  const s = await setup(t); const r = await s.send(s.wire.wire); assert.equal(r.status, 200); assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual(openBrowserRpcResponse(await r.json(), key, s.wire), { ok: true, value: { state: 'pending' } });
  const replay = await s.send(s.wire.wire); assert.equal(replay.status, 409); assert.equal(s.calls.length, 1);
});
test('wrong key and stale epoch cannot invoke executor', async t => {
  const s = await setup(t); const badKey = { ...s.wire.wire, tag: randomBytes(16).toString('base64url') };
  assert.equal((await s.send(badKey)).status, 409);
  const other = sealBrowserRpcRequest(s.wire.binding, s.wire.command, key, Date.now(), randomUUID());
  assert.equal((await s.send(other.wire)).status, 409); assert.equal(s.calls.length, 0);
});
test('unsupported route and method, wrong media type, malformed and oversized body never execute', async t => {
  const s = await setup(t);
  for (const path of ['/rpc?x=1', '/anything', '/epoch?challenge=bad']) assert.notEqual((await fetch(s.url + path)).status, 200);
  assert.equal((await fetch(s.url + '/rpc', { method: 'POST', body: '{}' })).status, 415);
  assert.equal((await fetch(s.url + '/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' })).status, 409);
  assert.equal((await fetch(s.url + '/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'x'.repeat(65537) })).status, 413);
  assert.equal(s.calls.length, 0);
});
test('slow body times out before executing a command', async t => {
  const s = await setup(t, { bodyTimeoutMs: 100 });
  const status = await new Promise((resolve, reject) => {
    const r = httpRequest(s.url + '/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } }, response => { response.resume(); resolve(response.statusCode); });
    r.on('error', reject); r.write('{');
  });
  assert.equal(status, 408); assert.equal(s.calls.length, 0);
});
