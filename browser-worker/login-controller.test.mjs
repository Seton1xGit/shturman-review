import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createLoginContext } from './login-context.mjs';
import { createLoginController } from './login-controller.mjs';

const html = '<!doctype html><html><body><label>Почта<input id="user" autocomplete="off"></label><label>Пароль<input id="password" type="password" autocomplete="off"></label><button id="go" onclick="document.getElementById(\'result\').textContent=\'sent\'">Войти</button><div id="result"></div></body></html>';
async function setup(t, options) {
  const session = await createLoginContext(); t.after(() => session.close());
  await session.context.route('https://passport.yandex.ru/**', route => route.fulfill({ contentType: 'text/html', body: html }));
  await session.context.route('https://direct.yandex.ru/**', route => route.fulfill({ contentType: 'text/html', body: html }));
  const controller = await createLoginController(session, options);
  const result = await session.channel.call('browser_navigate', { url: 'https://passport.yandex.ru/auth' }); assert.ok(!result.isError);
  const point = async selector => { const r = await session.page.locator(selector).boundingBox(); return { kind: 'click', x: Math.floor(r.x + r.width / 2), y: Math.floor(r.y + r.height / 2) }; };
  return { session, controller, point };
}

test('real official MCP click, text and key affect only the selected login controls', async t => {
  const { session, controller, point } = await setup(t);
  let frame = await controller.frame(); assert.equal(frame.manualInputAvailable, true); assert.equal(frame.mimeType, 'image/png');
  assert.ok(Buffer.from(frame.data, 'base64').length > 100); assert.ok(frame.frameId);
  await controller.input(frame.frameId, await point('#user'));
  frame = await controller.frame(); await controller.input(frame.frameId, { kind: 'type', text: 'synthetic-only@example.test' });
  assert.equal(await session.page.locator('#user').inputValue(), 'synthetic-only@example.test');
  frame = await controller.frame(); await controller.input(frame.frameId, await point('#password'));
  frame = await controller.frame(); await controller.input(frame.frameId, { kind: 'type', text: 'fixture-only-secret' });
  assert.equal(await session.page.locator('#password').inputValue(), 'fixture-only-secret');
  await session.page.evaluate(() => console.error('fixture-only-secret'));
  frame = await controller.frame(); await controller.input(frame.frameId, { kind: 'key', key: 'Backspace' });
  assert.equal(await session.page.locator('#password').inputValue(), 'fixture-only-secre');
  await session.page.evaluate(() => console.error('fixture-only-secre synthetic-only@example.test'));
  frame = await controller.frame(); await controller.input(frame.frameId, await point('#go'));
  assert.equal(await session.page.locator('#result').innerText(), 'sent');
  async function checkFiles(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await checkFiles(path);
      else if (entry.isFile()) {
        const bytes = await readFile(path);
        for (const value of ['fixture-only-secre', 'synthetic-only@example.test']) assert.equal(bytes.includes(Buffer.from(value)), false, 'MCP must not persist input text');
      }
    }
  }
  await checkFiles(session.outputDir);
  t.diagnostic('Only synthetic fields and credentials; no real provider login');
});

test('foreign, reused and expired frames cannot perform a click', async t => {
  const { session, controller, point } = await setup(t, { ttlMs: 200 });
  const frame = await controller.frame(), click = await point('#go');
  await assert.rejects(() => controller.input(randomUUID(), click), { code: 'stale_frame' });
  await sleep(250); await assert.rejects(() => controller.input(frame.frameId, click), { code: 'stale_frame' });
  assert.equal(await session.page.locator('#result').innerText(), '');
  const fresh = await controller.frame(); await controller.input(fresh.frameId, click);
  await assert.rejects(() => controller.input(fresh.frameId, click), { code: 'stale_frame' });
  assert.equal(await session.page.locator('#result').innerText(), 'sent');
});

test('page mutation and navigation invalidate the captured frame', async t => {
  const { session, controller, point } = await setup(t); let frame = await controller.frame(); const click = await point('#go');
  await session.page.locator('#go').evaluate(node => { node.textContent = 'Changed'; });
  await assert.rejects(() => controller.input(frame.frameId, click), { code: 'stale_frame' });
  assert.equal(await session.page.locator('#result').innerText(), '');
  frame = await controller.frame();
  await session.page.locator('#user').evaluate(node => { node.value = 'changed-without-an-input-event'; });
  await assert.rejects(() => controller.input(frame.frameId, click), { code: 'stale_frame' });
  assert.equal(await session.page.locator('#result').innerText(), '');
  frame = await controller.frame(); await session.page.goto('https://passport.yandex.ru/auth/other');
  await assert.rejects(() => controller.input(frame.frameId, click), { code: 'stale_frame' });
  assert.equal(await session.page.locator('#result').innerText(), '');
});

test('Direct and account settings remain visible but refuse manual input', async t => {
  const { session, controller } = await setup(t);
  for (const url of ['https://direct.yandex.ru/', 'https://passport.yandex.ru/profile']) {
    await session.page.goto(url); const frame = await controller.frame(); assert.equal(frame.manualInputAvailable, false);
    await assert.rejects(() => controller.input(frame.frameId, { kind: 'click', x: 1, y: 1 }), { code: 'page_not_allowed' });
    assert.equal(await session.page.locator('#result').innerText(), '');
  }
});

test('the observed modern Yandex login path is allowed but adjacent settings are not', async t => {
  const { session, controller, point } = await setup(t);
  await session.page.goto('https://passport.yandex.ru/pwl-yandex/auth/add');
  const frame = await controller.frame(); assert.equal(frame.manualInputAvailable, true);
  await controller.input(frame.frameId, await point('#go'));
  assert.equal(await session.page.locator('#result').innerText(), 'sent');
  await session.page.goto('https://passport.yandex.ru/pwl-yandex/account/delete');
  const denied = await controller.frame(); assert.equal(denied.manualInputAvailable, false);
  await assert.rejects(() => controller.input(denied.frameId, { kind: 'key', key: 'Enter' }), { code: 'page_not_allowed' });
  assert.equal(await session.page.locator('#result').innerText(), '');
});

test('invalid keys, coordinates and unfocused text have no effect', async t => {
  const { session, controller } = await setup(t); const frame = await controller.frame();
  for (const input of [{ kind: 'key', key: 'Control+L' }, { kind: 'click', x: -1, y: 1 }, { kind: 'click', x: 5000, y: 1 }, { kind: 'type', text: 'not-focused' }]) {
    await assert.rejects(() => controller.input(frame.frameId, input), { code: 'invalid_input' });
  }
  assert.equal(await session.page.locator('#user').inputValue(), ''); assert.equal(await session.page.locator('#result').innerText(), '');
});
