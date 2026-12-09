// Run after next build against a separate test database. Never uses production credentials.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { resolve, join } from 'node:path';

const standalone = resolve(process.argv[2] ?? '.next/standalone');
await access(join(standalone, 'server.js'));
const database = process.env.TEST_DATABASE_URL;
assert(database && new URL(database).pathname.endsWith('_test'), 'A separate TEST_DATABASE_URL ending in _test is required');
assert(database !== process.env.DATABASE_URL, 'The working database must not be used');
const reservation = createServer();
await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
const address = reservation.address(); assert(address && typeof address !== 'string');
const port = address.port, base = `http://127.0.0.1:${port}`;
await new Promise(resolve => reservation.close(resolve));
const child = spawn(process.execPath, [join(standalone, 'server.js')], {
  cwd: standalone, windowsHide: true, stdio: 'ignore',
  env: { ...process.env, HOSTNAME: '127.0.0.1', PORT: String(port), APP_URL: base, DATABASE_URL: database,
    AUTH_SECRET: 'browser-runtime-check-fixture-only-0000000000', TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 96).toString('base64'),
    YANDEX_LOGIN_CLIENT_ID: 'fixture', YANDEX_LOGIN_CLIENT_SECRET: 'fixture',
    BROWSER_RPC_URL: '', BROWSER_RPC_KEY: '', AD_SPENDING_ENABLED: 'false' },
});
const exited = once(child, 'exit');
const checks = [];
let succeeded = false;
try {
  let ready = false;
  for (let i = 0; i < 80; i++) {
    assert(child.exitCode === null, 'The compiled server exited before becoming ready');
    try { const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) }); await r.arrayBuffer(); if (r.status === 200) { ready = true; break; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert(ready, 'The compiled server did not become ready against the separate test database');
  for (const [path, method, origin, expected] of [
    ['/api/health', 'GET', null, 200], ['/', 'GET', null, 200],
    ['/api/connections/direct/browser', 'GET', null, 401],
    ['/api/connections/direct/browser', 'POST', base, 401],
    ['/api/connections/direct/browser', 'POST', 'https://foreign.example', 403],
  ]) {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
      body: method === 'POST' ? '{}' : undefined, redirect: 'manual', signal: AbortSignal.timeout(10000) });
    assert.equal(r.status, expected, `${method} ${path}`);
    if (path.endsWith('/browser')) {
      assert.equal(r.headers.get('cache-control'), 'no-store, private');
      assert.equal(r.headers.get('cross-origin-resource-policy'), 'same-origin');
      assert.match(r.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    }
    const body = await r.text(); assert(!body.includes(database), 'Database configuration leaked into a response');
    checks.push({ path, method, status: r.status });
  }
  succeeded = true;
} finally {
  if (child.exitCode === null) child.kill();
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try { await exited; } finally { clearTimeout(timer); }
  const closed = await new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(false); }); socket.once('error', () => resolve(true));
  });
  assert(closed, 'The test server port was left open');
}
if (succeeded) console.log(JSON.stringify({ compiledStandaloneServer: true, checks, routeSecurityHeadersVerified: true,
  processStopped: true, ownPortClosed: true, productionDatabaseUsed: false, personalYandexLoginTested: false, spendingEnabled: false }));
