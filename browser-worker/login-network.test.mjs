import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { createLoginContext } from './login-context.mjs';

test('real Chromium cannot bypass proxy with a direct loopback URL or a private DNS answer', async t => {
  let contacts = 0;
  const peer = createServer(socket => { ++contacts; socket.end(); }); await new Promise(resolve => peer.listen(443, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => peer.close(resolve)));
  await new Promise((resolve, reject) => { const socket = connect(443, '127.0.0.1'); socket.once('error', reject); socket.once('close', resolve); }); assert.equal(contacts, 1);
  const session = await createLoginContext({ allowedOrigins: ['https://allowed.test'], resolve4: async () => ['127.0.0.1'] }); t.after(() => session.close());
  // Remove page routing intentionally: this proves the independent proxy layer.
  await session.context.unroute('**/*');
  const httpResponse = await session.page.goto('http://127.0.0.1:443/', { timeout: 5000 });
  assert.equal(httpResponse.status(), 405); assert.equal(contacts, 1);
  for (const url of ['https://127.0.0.1/', 'https://allowed.test/']) {
    await assert.rejects(() => session.page.goto(url, { timeout: 5000 }));
    await sleep(20); assert.equal(contacts, 1, url);
  }
  t.diagnostic('A real reachable TCP peer received zero browser connections, without page routing');
});
