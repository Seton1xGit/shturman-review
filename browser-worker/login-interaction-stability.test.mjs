import test from 'node:test';
import assert from 'node:assert/strict';
import { createLoginContext } from './login-context.mjs';
import { createLoginController } from './login-controller.mjs';

const html = '<!doctype html><html><body><label>Телефон<input id="phone" type="tel"></label><input id="nonce" type="hidden" value="first"><button id="go" onclick="window.submitted=true">Продолжить</button><div id="clock">Осталось 30 секунд</div></body></html>';
async function setup(t) {
  const session = await createLoginContext(); t.after(() => session.close());
  await session.context.route('https://passport.yandex.ru/**', route => route.fulfill({ contentType: 'text/html', body: html }));
  const controller = await createLoginController(session);
  assert.ok(!(await session.channel.call('browser_navigate', { url: 'https://passport.yandex.ru/auth' })).isError);
  const box = await session.page.locator('#phone').boundingBox();
  await controller.input((await controller.frame()).frameId, { kind: 'click', x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2) });
  return { session, controller };
}

test('a changing cosmetic timer and hidden nonce do not invalidate the focused phone input', async t => {
  const { session, controller } = await setup(t), frame = await controller.frame();
  await session.page.evaluate(() => { document.querySelector('#clock').textContent = 'Осталось 29 секунд'; document.querySelector('#nonce').value = 'second'; });
  await controller.input(frame.frameId, { kind: 'type', text: '70000000000' });
  assert.equal(await session.page.locator('#phone').inputValue(), '70000000000');
  assert.equal(await session.page.evaluate(() => Boolean(window.submitted)), false);
});

test('a continuously changing timer allows a coherent frame and a real MCP phone input', async t => {
  const { session, controller } = await setup(t);
  await session.page.evaluate(() => { let n = 0; window.timer = setInterval(() => { document.querySelector('#clock').textContent = `Осталось ${++n}`; }, 20); });
  const frame = await controller.frame();
  assert.equal(frame.manualInputAvailable, true);
  await controller.input(frame.frameId, { kind: 'type', text: '71111111111' });
  assert.equal(await session.page.locator('#phone').inputValue(), '71111111111');
});

test('replacing a focused field with an identical element still rejects the old frame', async t => {
  const { session, controller } = await setup(t), frame = await controller.frame();
  await session.page.locator('#phone').evaluate(node => { const replacement = node.cloneNode(true); node.replaceWith(replacement); replacement.focus(); });
  await assert.rejects(() => controller.input(frame.frameId, { kind: 'type', text: 'never-forwarded' }), { code: 'stale_frame' });
  assert.equal(await session.page.locator('#phone').inputValue(), '');
});

test('a changed submit button is not activated from an older image', async t => {
  const { session, controller } = await setup(t), frame = await controller.frame(), box = await session.page.locator('#go').boundingBox();
  await session.page.locator('#go').evaluate(node => { node.textContent = 'Другое действие'; });
  await assert.rejects(() => controller.input(frame.frameId, { kind: 'click', x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2) }), { code: 'stale_frame' });
  assert.equal(await session.page.evaluate(() => Boolean(window.submitted)), false);
});
