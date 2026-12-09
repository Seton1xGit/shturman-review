import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { SessionSupervisor } from './session-supervisor.mjs';

async function runningProcesses(rootOrPids) {
  const processes = new Map();
  for (const p of await readdir('/proc')) {
    if (!/^[0-9]+$/.test(p)) continue;
    try {
      const s = await readFile(`/proc/${p}/stat`, 'utf8');
      const f = s.slice(s.lastIndexOf(')') + 2).split(' ');
      if (!['Z', 'X'].includes(f[0])) processes.set(Number(p), Number(f[1]));
    } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ESRCH') throw e; }
  }
  if (Array.isArray(rootOrPids)) return rootOrPids.filter(p => processes.has(p));
  const found = new Set([rootOrPids]);
  let changed;
  do {
    changed = false;
    for (const [pid, parent] of processes) if (found.has(parent) && !found.has(pid)) { found.add(pid); changed = true; }
  } while (changed);
  return [...found].filter(p => processes.has(p));
}
test('supervisor runs genuine Chromium through MCP and kills all running processes on deadline', async t => {
  assert.notEqual(process.getuid(), 0);
  const s = new SessionSupervisor({ childUrl: new URL('./test-fixtures/real-browser-child.mjs', import.meta.url) }); t.after(() => s.close());
  const binding = { owner: randomUUID(), attemptId: randomUUID(), connectionId: randomUUID(), connectionVersion: randomUUID(), clientId: '123', login: 'example', expiresAt: Date.now() + 30000 };
  const request = action => ({ binding, command: { action }, wire: { id: randomUUID(), expiresAt: Date.now() + 15000 } });
  const first = await s.execute(request('start'));
  assert.equal(first.ok, true); assert.equal(first.value.title, 'Supervised fixture'); assert.ok(first.value.version);
  const group = await runningProcesses(first.value.pid); assert.ok(group.length >= 3, 'actual Chromium descendants must exist');
  const deadline = Date.now() + 2400;
  const result = await s.execute({ ...request('status'), wire: { id: randomUUID(), expiresAt: deadline } });
  assert.deepEqual(result, { ok: false, error: 'unknown_outcome' });
  assert.ok(Date.now() < deadline); assert.deepEqual(await runningProcesses(group), []); assert.equal(existsSync(first.value.tempDirectory), false);
  t.diagnostic(JSON.stringify({ actualChromium: first.value.version, processesStopped: group.length, actualProviderLogin: false }));
});

test('a Node child crash also stops Chromium which has a separate process group', async t => {
  const s = new SessionSupervisor({ childUrl: new URL('./test-fixtures/real-browser-child.mjs', import.meta.url) }); t.after(() => s.close());
  const binding = { owner: randomUUID(), attemptId: randomUUID(), connectionId: randomUUID(), connectionVersion: randomUUID(), clientId: '123', login: 'example', expiresAt: Date.now() + 30000 };
  const request = action => ({ binding, command: { action }, wire: { id: randomUUID(), expiresAt: Date.now() + 15000 } });
  const first = await s.execute(request('start')); assert.equal(first.ok, true);
  const tree = await runningProcesses(first.value.pid); assert.ok(tree.length >= 3);
  assert.deepEqual(await s.execute(request('frame')), { ok: false, error: 'unknown_outcome' });
  assert.deepEqual(await runningProcesses(tree), []); assert.equal(existsSync(first.value.tempDirectory), false);
});
