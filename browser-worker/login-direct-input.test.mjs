import test from 'node:test';
import assert from 'node:assert/strict';
import { createLoginContext } from './login-context.mjs';
import { createLoginController } from './login-controller.mjs';

async function setup(t) {
  const session = await createLoginContext(); t.after(() => session.close());
  await session.context.route('https://passport.yandex.ru/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><label>Телефон<input id="phone" type="tel"></label><label>Код<input id="code"></label><button id="go">Продолжить</button>' }));
  const controller = await createLoginController(session);
  await session.channel.call('browser_navigate', { url: 'https://passport.yandex.ru/auth' });
  const box = await session.page.locator('#phone').boundingBox();
  await controller.input((await controller.frame()).frameId, { kind: 'click', x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2) });
  return { session, controller };
}
test('direct text appends through official MCP and preserves caret editing', async t => {
  const { session, controller } = await setup(t);
  async function insert(text) { const frame = await controller.frame(); await controller.input(frame.frameId, { kind: 'insert', text, target: frame.interaction.inputTarget }); }
  await insert('7000'); await insert('111'); assert.equal(await session.page.locator('#phone').inputValue(), '7000111');
  await session.page.locator('#phone').evaluate(node => node.setSelectionRange(1, 4));
  await insert('999'); assert.equal(await session.page.locator('#phone').inputValue(), '7999111');
  await insert('8'); assert.equal(await session.page.locator('#phone').inputValue(), '79998111');
});
test('field metadata identifies nodes without exposing their values', async t => {
  const { session, controller } = await setup(t);
  await session.page.locator('#phone').fill('fixture-private-phone'); const first = await controller.frame(), second = await controller.frame();
  assert.equal(first.interaction.inputTarget, second.interaction.inputTarget);
  assert.ok(first.interaction.fields.some(field => field.target === first.interaction.inputTarget));
  assert.ok(!JSON.stringify(first.interaction).includes('fixture-private-phone'));
  await session.page.locator('#phone').evaluate(node => node.replaceWith(node.cloneNode(true)));
  await session.page.locator('#phone').focus(); const changed = await controller.frame();
  assert.notEqual(changed.interaction.inputTarget, first.interaction.inputTarget);
});
test('buffered text for another field is refused without typing', async t => {
  const { session, controller } = await setup(t), first = await controller.frame();
  await session.page.locator('#code').focus(); const next = await controller.frame();
  await assert.rejects(controller.input(next.frameId, { kind: 'insert', text: 'not-for-code', target: first.interaction.inputTarget }), error => error.code === 'stale_frame');
  assert.equal(await session.page.locator('#code').inputValue(), '');
});
test('insertions handle Unicode and refuse oversized or empty input', async t => {
  const { session, controller } = await setup(t);
  let frame = await controller.frame();
  await controller.input(frame.frameId, { kind: 'insert', text: 'Я🙂', target: frame.interaction.inputTarget });
  assert.equal(await session.page.locator('#phone').inputValue(), 'Я🙂');
  for (const text of ['', 'x'.repeat(4097)]) {
    frame = await controller.frame();
    await assert.rejects(controller.input(frame.frameId, { kind: 'insert', text, target: frame.interaction.inputTarget }), error => error.code === 'invalid_input');
  }
});

test('select all and backwards tab work in the selected remote field', async t => {
  const { session, controller } = await setup(t);
  let frame = await controller.frame(); await controller.input(frame.frameId, { kind: 'insert', text: '7000', target: frame.interaction.inputTarget });
  frame = await controller.frame(); await controller.input(frame.frameId, { kind: 'key', key: 'ControlOrMeta+A' });
  frame = await controller.frame(); await controller.input(frame.frameId, { kind: 'insert', text: '7111', target: frame.interaction.inputTarget });
  assert.equal(await session.page.locator('#phone').inputValue(), '7111');
  frame = await controller.frame(); await controller.input(frame.frameId, { kind: 'key', key: 'Tab' });
  assert.equal(await session.page.evaluate(() => document.activeElement.id), 'code');
  frame = await controller.frame(); await controller.input(frame.frameId, { kind: 'key', key: 'Shift+Tab' });
  assert.equal(await session.page.evaluate(() => document.activeElement.id), 'phone');
});

test('a read-only frame in a second window does not cancel the first window input', async t => {
  const { session, controller } = await setup(t), first = await controller.frame();
  await controller.frame();
  await controller.input(first.frameId, { kind: 'insert', text: '7000111', target: first.interaction.inputTarget });
  assert.equal(await session.page.locator('#phone').inputValue(), '7000111');
});

test('one click consumes all previously issued frames across windows', async t => {
  const { controller } = await setup(t), first = await controller.frame(), second = await controller.frame();
  await controller.input(first.frameId, { kind: 'key', key: 'Tab' });
  await assert.rejects(controller.input(second.frameId, { kind: 'key', key: 'Tab' }), error => error.code === 'stale_frame');
});

test('only eight unexpired frames are retained', async t => {
  const { controller } = await setup(t), first = await controller.frame(); let last;
  for (let i = 0; i < 8; i++) last = await controller.frame();
  await assert.rejects(controller.input(first.frameId, { kind: 'key', key: 'Tab' }), error => error.code === 'stale_frame');
  await controller.input(last.frameId, { kind: 'key', key: 'Tab' });
});
