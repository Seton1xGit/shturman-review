import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createLoginContext } from './login-context.mjs';
import { createLoginController } from './login-controller.mjs';
import { BrowserOAuthFlow } from './oauth-flow.mjs';

const appId = 'a'.repeat(32), code = '7654321';
const binding = () => ({ owner: 'synthetic-owner', attemptId: randomUUID(), connectionId: randomUUID(), connectionVersion: randomUUID(), clientId: '12345', login: 'fixture-owner', expiresAt: Date.now() + 600000 });
async function setup(t, mode = 'normal', restored) {
  const session = await createLoginContext({ storageState: restored?.storageState }); t.after(() => session.close());
  let authorization;
  await session.context.route('https://oauth.yandex.ru/authorize?**', route => {
    authorization = new URL(route.request().url()); const target = new URL('https://oauth.yandex.ru/verification_code');
    target.searchParams.set('code', code); target.searchParams.set('state', mode === 'wrong-state' ? randomUUID() : authorization.searchParams.get('state'));
    if (mode === 'duplicate-code') target.searchParams.append('code', '8765432');
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset="utf-8"><button onclick="location.href=${JSON.stringify(target.toString()).replaceAll('"', '&quot;')}">Разрешить</button>` });
  });
  await session.context.route('https://passport.yandex.ru/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><input placeholder="Логин">' }));
  await session.context.route('https://direct.yandex.ru/**', route => mode === 'login-required'
    ? route.fulfill({ status: 302, headers: { Location: 'https://passport.yandex.ru/auth' }, body: '' })
    : route.fulfill({ contentType: 'text/html', body: `<!doctype html><nav><button>${mode === 'wrong-login' ? 'foreign-owner' : 'fixture-owner'}</button></nav><script>document.cookie='synthetic_session=fixture-private-cookie;path=/;secure;samesite=lax'</script>` }));
  const flow = new BrowserOAuthFlow(session, binding(), appId, restored), controller = await createLoginController(session, { additionalPage: url => flow.allowsManualInput(url) });
  return { session, flow, controller, authorization: () => authorization };
}
async function allow(f) {
  const frame = await f.controller.frame(), point = await f.session.page.getByRole('button', { name: 'Разрешить', exact: true }).boundingBox();
  assert(point); await f.controller.input(frame.frameId, { kind: 'click', x: Math.floor(point.x + point.width / 2), y: Math.floor(point.y + point.height / 2) });
}
test('real MCP OAuth consent captures only its own state and clears the code page before a screenshot', async t => {
  const f = await setup(t); await f.flow.start(); assert.equal(f.controller.manualInputAvailable(), true);
  assert.equal(f.authorization().searchParams.get('client_id'), appId); assert.equal(f.authorization().searchParams.get('scope'), 'direct:api');
  await allow(f);
  assert.equal(new URL(f.session.page.url()).pathname, '/verification_code');
  assert.equal((await f.session.page.locator('body').innerText()).includes(code), false);
  await f.flow.beforeFrame(); const frame = await f.controller.frame(); assert.equal(frame.manualInputAvailable, false);
  const status = await f.flow.status(); assert.equal(status.identityVerificationAvailable, true); assert.equal(status.identityVerified, false);
  const claim = await f.flow.finish(); assert.equal(claim.kind, 'oauth'); assert.equal(claim.code, code);
  assert.equal(createHash('sha256').update(claim.verifier).digest('base64url'), f.authorization().searchParams.get('code_challenge'));
  assert.equal(claim.flowId, f.authorization().searchParams.get('state')); assert.ok(claim.storageState.cookies.some(c => c.value === 'fixture-private-cookie'));
  async function checkFiles(directory) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, item.name);
      if (item.isDirectory()) await checkFiles(path);
      else if (item.isFile()) { const bytes = await readFile(path); assert.equal(bytes.includes(Buffer.from(code)), false, 'OAuth code leaked into a transcript'); assert.equal(bytes.includes(Buffer.from(claim.verifier)), false); }
    }
  }
  await checkFiles(f.session.outputDir);
  await assert.rejects(() => f.flow.activate(randomUUID()));
  assert.deepEqual(await f.flow.activate(claim.flowId), { state: 'connected', identityVerified: true });
  assert.equal((await f.flow.status()).state, 'connected');
  t.diagnostic('Synthetic OAuth and cabinet pages; no personal provider login');
});
for (const mode of ['wrong-state', 'duplicate-code']) test(`${mode} cannot produce an identity proof`, async t => {
  const f = await setup(t, mode); await f.flow.start(); await allow(f);
  await assert.rejects(() => f.flow.status()); await assert.rejects(() => f.flow.finish());
});
test('an unrelated visible login cannot complete the flow', async t => {
  const f = await setup(t, 'wrong-login'); await f.flow.start(); await allow(f);
  assert.equal((await f.flow.status()).identityVerificationAvailable, false); await assert.rejects(() => f.flow.finish());
});
test('manual OAuth input is restricted to this application, state and exact scope', async t => {
  const f = await setup(t); const original = new URL(f.flow.authorizationUrl()); assert.equal(f.flow.allowsManualInput(original), true);
  for (const [field, value] of [['client_id', 'b'.repeat(32)], ['state', randomUUID()], ['scope', 'direct:api login:email'], ['redirect_uri', 'https://foreign.example']]) {
    const changed = new URL(original); changed.searchParams.set(field, value); assert.equal(f.flow.allowsManualInput(changed), false);
  }
  for (const value of ['https://oauth.yandex.ru/client/settings', 'https://direct.yandex.ru/registered/main.pl', 'https://foreign.example/authorize']) assert.equal(f.flow.allowsManualInput(value), false);
});
test('restoration has no new OAuth code and needs a matching private activation receipt', async t => {
  const profile = { cookies: [{ name: 'synthetic_session', value: 'fixture-private-cookie', domain: 'direct.yandex.ru', path: '/', expires: -1, httpOnly: false, secure: true, sameSite: 'Lax' }], origins: [] }, flowId = randomUUID();
  const f = await setup(t, 'normal', { flowId, storageState: profile }); await f.flow.start();
  assert.equal(f.authorization(), undefined); assert.equal((await f.flow.status()).identityVerified, false);
  const proof = await f.flow.finish(); assert.equal(proof.kind, 'restored'); assert.equal(proof.flowId, flowId); assert.equal('code' in proof, false); assert.equal('verifier' in proof, false);
  await assert.rejects(() => f.flow.activate(randomUUID())); assert.equal((await f.flow.status()).state, 'pending');
  await f.flow.activate(flowId); assert.equal((await f.flow.status()).identityVerified, true);
});
test('restored cookies that require login cannot be reused as identity', async t => {
  const f = await setup(t, 'login-required', { flowId: randomUUID(), storageState: { cookies: [], origins: [] } });
  await assert.rejects(() => f.flow.start()); await assert.rejects(() => f.flow.finish());
});
test('a later login page invalidates an already captured OAuth identity', async t => {
  const f = await setup(t); await f.flow.start(); await allow(f); await f.flow.status();
  const result = await f.session.channel.call('browser_navigate', { url: 'https://passport.yandex.ru/auth' }); assert.equal(result.isError, undefined);
  await assert.rejects(() => f.flow.finish());
});
