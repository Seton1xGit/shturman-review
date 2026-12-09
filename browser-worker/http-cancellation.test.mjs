import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { createBrowserServer } from './server.mjs';
import { SessionSupervisor } from './session-supervisor.mjs';
import { openBrowserRpcEpoch, openBrowserRpcResponse, sealBrowserRpcRequest } from '../src/server/integrations/browser-rpc-protocol.ts';

test('HTTP disconnect stops the actual running executor without waiting for the command deadline', async t => {
  const key = randomBytes(32).toString('base64');
  const supervisor = new SessionSupervisor({ childUrl: new URL('./test-fixtures/supervised-child.mjs', import.meta.url) });
  let observed;
  const started = new Promise(resolve => { observed = resolve; });
  const server = createBrowserServer({ key, executor: {
    execute: request => { if (request.command.action === 'status') observed(); return supervisor.execute(request); },
    cancel: b => supervisor.cancel(b), close: () => supervisor.close(),
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await supervisor.close(); await new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}`, challenge = randomUUID();
  const epoch = openBrowserRpcEpoch(await (await fetch(url + '/epoch?challenge=' + challenge)).json(), challenge, key);
  const binding = { owner: randomUUID(), attemptId: randomUUID(), connectionId: randomUUID(), connectionVersion: randomUUID(), clientId: '123', login: 'example', expiresAt: Date.now() + 30000 };
  const first = sealBrowserRpcRequest(binding, { action: 'start' }, key, Date.now(), epoch);
  const response = await fetch(url + '/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(first.wire) });
  const result = openBrowserRpcResponse(await response.json(), key, first); assert.equal(result.ok, true);
  const request = sealBrowserRpcRequest(binding, { action: 'status' }, key, Date.now(), epoch);
  const pending = httpRequest(url + '/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  pending.on('error', () => {}); pending.end(JSON.stringify(request.wire)); await started; pending.destroy();
  const alive = () => { try { process.kill(result.value.pid, 0); return true; } catch { return false; } };
  const until = performance.now() + 1000;
  while (alive() && performance.now() < until) await sleep(10);
  assert.equal(alive(), false); assert.ok(Date.now() < request.wire.expiresAt);
});
