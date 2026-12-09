import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SessionSupervisor } from './session-supervisor.mjs';

const flowId = '10000000-0000-4000-8000-000000000001';
const binding = () => ({ owner: 'synthetic-owner', attemptId: randomUUID(), connectionId: randomUUID(), connectionVersion: randomUUID(), clientId: '12345', login: 'fixture-owner', expiresAt: Date.now() + 600000 });
const request = (binding, command) => ({ binding, command, wire: { id: randomUUID(), expiresAt: Date.now() + 10000 } });
async function setup(t) {
  const supervisor = new SessionSupervisor({ childUrl: new URL('./test-fixtures/identity-child.mjs', import.meta.url) }); t.after(() => supervisor.close());
  const b = binding(), started = await supervisor.execute(request(b, { action: 'start' })); assert.equal(started.ok, true);
  return { supervisor, b, started };
}
test('only an authenticated activation for the same source can move to the stored lease', async t => {
  const { supervisor, b } = await setup(t), connected = { ...b, expiresAt: Date.now() + 3600000 };
  assert.equal((await supervisor.execute(request(connected, { action: 'status' }))).error, 'identity_mismatch');
  assert.equal((await supervisor.execute(request(connected, { action: 'activate', flowId }))).value.identityVerified, true);
  assert.equal((await supervisor.execute(request(connected, { action: 'status' }))).ok, true);
  assert.equal((await supervisor.execute(request(b, { action: 'status' }))).error, 'identity_mismatch');
});
test('a different owner cannot activate or replace the current context', async t => {
  const { supervisor, b, started } = await setup(t), other = { ...b, owner: 'foreign-owner', expiresAt: Date.now() + 3600000 };
  for (const command of [{ action: 'activate', flowId }, { action: 'restore', flowId, storageState: { cookies: [], origins: [] } }]) assert.equal((await supervisor.execute(request(other, command))).error, 'identity_mismatch');
  const own = await supervisor.execute(request(b, { action: 'status' })); assert.equal(own.value.pid, started.value.pid); assert.equal(own.value.count, 2);
});
test('restoration stops the same old context before starting the new stored lease', async t => {
  const { supervisor, b, started } = await setup(t), next = { ...b, expiresAt: Date.now() + 3600000 };
  const restored = await supervisor.execute(request(next, { action: 'restore', flowId, storageState: { cookies: [], origins: [] } }));
  assert.equal(restored.ok, true); assert.notEqual(restored.value.pid, started.value.pid);
  assert.throws(() => process.kill(started.value.pid, 0), { code: 'ESRCH' });
});
test('an unconfirmed activation never upgrades the lease', async t => {
  const { supervisor, b, started } = await setup(t);
  const reply = await supervisor.execute(request({ ...b, expiresAt: Date.now() + 3600000 }, { action: 'activate', flowId: randomUUID() }));
  assert.equal(reply.error, 'unknown_outcome'); assert.throws(() => process.kill(started.value.pid, 0), { code: 'ESRCH' });
});
test('disconnect never changes the signed lease before closing a context', async t => {
  const { supervisor, b, started } = await setup(t);
  const changed = await supervisor.execute(request({ ...b, expiresAt: Date.now() + 3600000 }, { action: 'disconnect' }));
  assert.deepEqual(changed, { ok: false, error: 'identity_mismatch' });
  assert.equal((await supervisor.execute(request(b, { action: 'status' }))).value.pid, started.value.pid);
  assert.deepEqual(await supervisor.execute(request(b, { action: 'disconnect' })), { ok: true, value: { state: 'disconnected' } });
  assert.throws(() => process.kill(started.value.pid, 0), { code: 'ESRCH' });
});
