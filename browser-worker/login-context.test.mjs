import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { createLoginContext } from './login-context.mjs';
import { chromium } from 'playwright';

test('login context uses real MCP and restricts auxiliary browser capabilities', async t => {
  const session = await createLoginContext(); t.after(() => session.browser.close());
  await session.context.route('https://direct.yandex.ru/synthetic-check', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><h1>Local synthetic login surface</h1>' }));
  const result = await session.channel.call('browser_navigate', { url: 'https://direct.yandex.ru/synthetic-check' });
  assert.ok(!result.isError); assert.equal(await session.page.locator('h1').innerText(), 'Local synthetic login surface');
  const png = await session.page.screenshot({ type: 'png' }); assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  await t.test('foreign navigation is refused by the actual MCP channel', async () => {
    await assert.rejects(() => session.channel.call('browser_navigate', { url: 'https://unrelated.example/' }));
    assert.equal(await session.page.locator('h1').innerText(), 'Local synthetic login surface');
  });
  await t.test('service worker registration is explicitly blocked', async () => {
    const warning = session.page.waitForEvent('console', { predicate: message => message.type() === 'warning' && message.text() === 'Service Worker registration blocked by Playwright' });
    const outcome = await session.page.evaluate(async () => typeof await navigator.serviceWorker.register('/synthetic-worker.js'));
    assert.equal(outcome, 'undefined');
    assert.equal((await warning).text(), 'Service Worker registration blocked by Playwright');
    assert.deepEqual(session.context.serviceWorkers(), []);
  });
  await t.test('new pages are closed and the original page stays usable', async () => {
    await session.page.evaluate(() => { window.open('about:blank'); });
    await sleep(100); assert.deepEqual(session.context.pages(), [session.page]);
    assert.equal(await session.page.locator('h1').innerText(), 'Local synthetic login surface');
  });
  await t.test('WebSocket cannot reach a real local peer; an unrestricted control can', async () => {
    let upgrades = 0;
    const server = createServer(); server.on('upgrade', (_req, socket) => { ++upgrades; socket.destroy(); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const wsUrl = `ws://127.0.0.1:${server.address().port}/socket`;
      // about:blank avoids mixed-content restrictions masking the tested route.
      await session.page.goto('about:blank');
      const connect = page => page.evaluate(url => new Promise(resolve => {
        const ws = new WebSocket(url); ws.onclose = () => resolve('closed'); ws.onerror = () => {};
        setTimeout(() => { ws.close(); resolve('timeout'); }, 1000);
      }), wsUrl);
      assert.equal(await connect(session.page), 'closed'); assert.equal(upgrades, 0);
      await session.close();
      const controlBrowser = await chromium.launch({ headless: true, chromiumSandbox: true });
      try { const control = await controlBrowser.newContext(); const page = await control.newPage(); await connect(page); assert.equal(upgrades, 1); } finally { await controlBrowser.close(); }
    } finally { await new Promise(resolve => server.close(resolve)); }
  });
  t.diagnostic('Only synthetic pages; no personal Yandex sign-in or identity confirmation');
});
