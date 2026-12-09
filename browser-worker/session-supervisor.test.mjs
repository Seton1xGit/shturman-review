import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { SessionSupervisor } from './session-supervisor.mjs';

const binding = () => ({ owner: randomUUID(), attemptId: randomUUID(), connectionId: randomUUID(), connectionVersion: randomUUID(), clientId: '123', login: 'example', expiresAt: Date.now() + 30000 });
const request = (b, action, lifetime = 5000) => ({ binding: b, command: { action }, wire: { id: randomUUID(), expiresAt: Math.min(Date.now() + lifetime, b.expiresAt) } });
const create = options => new SessionSupervisor({ childUrl: new URL('./test-fixtures/supervised-child.mjs', import.meta.url), ...options });
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a session is tied to all source fields and cannot be taken over or closed', async t => {
  const s = create(); t.after(() => s.close()); const b = binding();
  const result = await s.execute(request(b, 'start')); assert.equal(result.ok, true); const pid = result.value.pid;
  for (const field of ['owner', 'attemptId', 'connectionId', 'connectionVersion', 'clientId', 'login', 'expiresAt']) {
    const changed = { ...b, [field]: field === 'expiresAt' ? b.expiresAt + 1 : randomUUID() };
    assert.equal((await s.execute(request(changed, 'disconnect'))).ok, false, field); assert.equal(alive(pid), true);
  }
  assert.equal((await s.execute(request(b, 'disconnect'))).ok, true); assert.equal(alive(pid), false);
});

test('expired or too short commands do not start a child', async t => {
  const s = create(); t.after(() => s.close()); const b = binding();
  assert.equal((await s.execute(request(b, 'start', -1))).ok, false);
  assert.equal((await s.execute(request(b, 'start', 300))).ok, false);
  assert.equal((await s.execute(request(b, 'status'))).ok, false);
});

test('credentials are not inherited by a child', async t => {
  const prior = process.env.BROWSER_RPC_KEY; process.env.BROWSER_RPC_KEY = 'test-secret';
  t.after(() => { if (prior === undefined) delete process.env.BROWSER_RPC_KEY; else process.env.BROWSER_RPC_KEY = prior; });
  const s = create(); t.after(() => s.close()); const result = await s.execute(request(binding(), 'start'));
  assert.equal(result.ok, true); assert.equal(result.value.leakedSecret, false);
});

test('deadline kills the actual executor group before a late effect and does not queue a busy command', async t => {
  const s = create(); t.after(() => s.close()); const b = binding(); const result = await s.execute(request(b, 'start'));
  const pid = result.value.pid; const end = Date.now() + 2400;
  const running = s.execute({ ...request(b, 'status'), wire: { id: randomUUID(), expiresAt: end } });
  await sleep(100);
  assert.deepEqual(await s.execute(request(b, 'status')), { ok: false, error: 'busy' });
  assert.deepEqual(await running, { ok: false, error: 'unknown_outcome' });
  assert.ok(Date.now() < end, 'stopping must finish before the signed deadline'); assert.equal(alive(pid), false);
  await sleep(2700); assert.equal(existsSync(`/tmp/shturman-deadline-${b.attemptId}`), false);
  assert.equal((await s.execute(request(b, 'status'))).ok, false);
});

test('crashed executor is discarded and can only be replaced by explicit start', async t => {
  const s = create(); t.after(() => s.close()); const b = binding(); const first = await s.execute(request(b, 'start'));
  assert.equal((await s.execute(request(b, 'frame'))).ok, false); assert.equal(alive(first.value.pid), false);
  assert.equal((await s.execute(request(b, 'status'))).ok, false);
  const next = await s.execute(request(b, 'start')); assert.equal(next.ok, true); assert.notEqual(next.value.pid, first.value.pid);
});

test('idle timeout closes the child without another HTTP call', async t => {
  const s = create({ idleMs: 200 }); t.after(() => s.close()); const r = await s.execute(request(binding(), 'start'));
  assert.equal(r.ok, true); await sleep(700); assert.equal(alive(r.value.pid), false);
});

test('closing supervisor kills its actual executor and refuses further commands', async () => {
  const s = create(); const b = binding(); const r = await s.execute(request(b, 'start'));
  await s.close(); assert.equal(alive(r.value.pid), false); assert.equal((await s.execute(request(b, 'start'))).ok, false);
});

test('explicit cancellation kills a running command and does not invoke it again', async t => {
  const s = create(); t.after(() => s.close()); const b = binding(); const first = await s.execute(request(b, 'start'));
  const running = s.execute(request(b, 'status', 10000)); await sleep(100); await s.cancel(b);
  assert.deepEqual(await running, { ok: false, error: 'unknown_outcome' }); assert.equal(alive(first.value.pid), false);
  assert.equal((await s.execute(request(b, 'status'))).ok, false);
});

test('a definitive rejected input preserves the live session for a fresh frame', async t => {
  const s = create(); t.after(() => s.close()); const b = binding(); const first = await s.execute(request(b, 'start'));
  assert.deepEqual(await s.execute(request(b, 'input')), { ok: false, error: 'invalid_input' });
  assert.equal(alive(first.value.pid), true);
  assert.equal((await s.execute(request(b, 'disconnect'))).ok, true); assert.equal(alive(first.value.pid), false);
});

test('temporary browser files are private to the attempt and removed after stopping', async t => {
  const s = create(); t.after(() => s.close()); const b = { ...binding(), login: 'cleanup-fixture' };
  const first = await s.execute(request(b, 'start')); assert.equal(first.ok, true);
  assert.match(first.value.tempDirectory, /^\/tmp\/shturman-browser-session-[A-Za-z0-9]+$/);
  assert.equal(existsSync(first.value.tempDirectory + '/fixture-private-marker'), true);
  await s.execute(request(b, 'disconnect')); assert.equal(existsSync(first.value.tempDirectory), false);
});
