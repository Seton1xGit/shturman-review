import { chromium } from 'playwright';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openBrowserMcp } from '../mcp-channel.mjs';

let browser, channel, page;
process.on('message', async message => {
  if (message.command.action === 'start') {
    browser = await chromium.launch({ headless: true, chromiumSandbox: true });
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    await context.route('https://example.test/**', route => route.fulfill({ contentType: 'text/html', body: '<h1>Supervised fixture</h1>' }));
    channel = await openBrowserMcp(context, { outputDir: await mkdtemp(join(tmpdir(), 'supervised-test-')), allowedOrigins: ['https://example.test'] });
    const result = await channel.call('browser_navigate', { url: 'https://example.test/' });
    if (result.isError) throw Error('Fixture navigation failed');
    page = context.pages()[0];
    process.send({ id: message.id, outcome: { ok: true, value: { pid: process.pid, tempDirectory: tmpdir(), title: await page.locator('h1').innerText(), version: browser.version() } } });
  } else if (message.command.action === 'frame') {
    process.exit(3);
  } else if (message.command.action === 'status') {
    await page.evaluate(id => { setTimeout(() => { void fetch('https://example.test/late-' + id); }, 3000); }, message.binding.attemptId);
    await page.waitForTimeout(60000);
    process.send({ id: message.id, outcome: { ok: true, value: { late: true } } });
  }
});
