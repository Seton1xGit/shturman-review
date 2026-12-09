import { createPrivateKey } from 'node:crypto';
import { createLoginController, LoginInputError } from './login-controller.mjs';
import { createLoginContext } from './login-context.mjs';
import { BrowserOAuthFlow } from './oauth-flow.mjs';
import { selectLoginQr, readLoginQrFrame } from './login-qr.mjs';

const desktopKey = process.env.DESKTOP_SIGNING_KEY ? createPrivateKey({key:Buffer.from(process.env.DESKTOP_SIGNING_KEY,'base64'),format:'der',type:'pkcs8'}) : undefined;
delete process.env.DESKTOP_SIGNING_KEY;
let session, controller, flow, busy = false;
const view = async () => ({ ...(flow ? await flow.status() : { state: 'pending', identityVerificationAvailable: false }), manualInputAvailable: controller.manualInputAvailable() });
const unavailable = () => ({ ok: false, error: 'unavailable' });
const stop = async () => { try { await session?.close(); } finally { process.exit(1); } };
process.on('disconnect', () => { void stop(); });
process.on('uncaughtException', () => process.exit(1));
process.on('unhandledRejection', () => process.exit(1));
process.on('message', async message => {
  if (busy || !message || typeof message.id !== 'string' || !Number.isSafeInteger(message.deadline) || message.deadline <= Date.now()) return;
  busy = true;
  let outcome;
  try {
    const action = message.command?.action;
    if (action === 'start' || action === 'restore') {
      if (!session) {
        const appId = process.env.YANDEX_DIRECT_CLIENT_ID;
        if (action === 'restore' && !appId) throw Error('Browser identity is not configured');
        session = await createLoginContext({ storageState: action === 'restore' ? message.command.storageState : undefined,
          ...(action === 'start' && process.env.BROWSER_DESKTOP_URL ? { desktop: { url: process.env.BROWSER_DESKTOP_URL, key: desktopKey, binding:message.binding } } : {}) });
        flow = appId ? new BrowserOAuthFlow(session, message.binding, appId, action === 'restore' ? { flowId: message.command.flowId } : undefined) : undefined;
        controller = await createLoginController(session, { additionalPage: url => Boolean(flow?.allowsManualInput(url)) });
        session.browser.on('disconnected', () => process.exit(1));
        if (flow) await flow.start();
        else {
          const result = await session.channel.call('browser_navigate', { url: 'https://passport.yandex.ru/auth?retpath=https%3A%2F%2Fdirect.yandex.ru%2F' });
          if (result.isError) throw Error('Navigation unavailable');
        }
      }
      outcome = { ok: true, value: await view() };
    } else if (action === 'status' && session) {
      outcome = { ok: true, value: await view() };
    } else if (action === 'frame' && session) {
      await flow?.beforeFrame(); outcome = { ok: true, value: await controller.frame() };
    } else if (action === 'qr' && session) {
      await flow?.beforeFrame();
      const current = flow ? await flow.status() : undefined;
      const qr = current?.identityVerificationAvailable || current?.identityVerified ? { kind: 'displayed' } : await selectLoginQr(session);
      outcome = ['unavailable', 'restart_required'].includes(qr.kind)
        ? { ok: false, error: 'invalid_input' } : { ok: true, value: await view() };
    } else if (action === 'qr_frame' && session) {
      await flow?.beforeFrame();
      try { outcome = { ok: true, value: await readLoginQrFrame(session, message.binding.expiresAt) }; }
      catch { outcome = { ok: false, error: 'invalid_input' }; }
    } else if (action === 'input' && session) {
      await flow?.beforeFrame(); await controller.input(message.command.frameId, message.command.input);
      outcome = { ok: true, value: await view() };
    } else if (action === 'finish' && flow) {
      outcome = { ok: true, value: await flow.finish() };
    } else if (action === 'activate' && flow) {
      outcome = { ok: true, value: await flow.activate(message.command.flowId) };
    } else {
      outcome = unavailable();
    }
  } catch (error) {
    outcome = error instanceof LoginInputError && error.code !== 'unknown_outcome' ? { ok: false, error: 'invalid_input' } : { ok: false, error: 'unknown_outcome' };
  }
  finally { busy = false; }
  if (Date.now() >= message.deadline) { void stop(); return; }
  if (process.connected) process.send({ id: message.id, outcome }, error => { if (error) void stop(); });
});
