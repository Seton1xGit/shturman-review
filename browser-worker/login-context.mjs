import { connectDesktop } from './desktop-client.mjs';
import { chromium } from 'playwright';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBrowserMcp } from './mcp-channel.mjs';
import { openEgressProxy } from './egress-proxy.mjs';

export const loginOrigins = Object.freeze(['https://direct.yandex.ru', 'https://oauth.yandex.ru', 'https://passport.yandex.ru', 'https://sso.passport.yandex.ru', 'https://yandex.ru', 'https://yastatic.net', 'https://avatars.mds.yandex.net']);

// Trusted construction only; neither origins nor initial URL come from RPC commands.
export async function createLoginContext({ allowedOrigins = loginOrigins, resolve4, storageState, desktop } = {}) {
  const allowedHosts = allowedOrigins.map(origin => {
    const u = new URL(origin);
    if (u.protocol !== 'https:' || u.origin !== origin || u.port || u.username || u.password) throw Error('Invalid browser origin');
    return u.hostname;
  });
  const proxy = await openEgressProxy({ allowedHosts, resolve4, desktop: Boolean(desktop) });
  let browser, remote;
  const close = async () => { try { await browser?.close(); } finally { try { await remote?.close(); } finally { await proxy.close(); } } };
  try {
    if (desktop) remote = await connectDesktop(desktop);
    browser = remote ? await chromium.connect(remote.endpoint, { headers: remote.headers, timeout: 10000 }) : await chromium.launch({
      headless: true, chromiumSandbox: true,
      env: Object.fromEntries(['PATH','HOME','TMPDIR','XDG_CACHE_HOME','PLAYWRIGHT_BROWSERS_PATH','LANG'].filter(k => process.env[k]).map(k => [k,process.env[k]])),
      proxy: { server: proxy.url, bypass: '<-loopback>' },
      args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    });
    browser.on('disconnected', () => { void proxy.close().catch(() => {}); });
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, locale: 'ru-RU', serviceWorkers: 'block', acceptDownloads: false, permissions: [], ...(desktop ? { proxy: { server: proxy.url, bypass: '<-loopback>' } } : {}), ...(storageState ? { storageState } : {}) });
    await context.routeWebSocket('**/*', socket => socket.close());
    const page = await context.newPage();
    context.on('page', other => { if (other !== page) void other.close().catch(() => {}); });
    const outputDir = await mkdtemp(join(tmpdir(), 'shturman-browser-'));
    const channel = await openBrowserMcp(context, { outputDir, allowedOrigins, snapshotMode: desktop ? 'none' : 'full' });
    return { browser, context, page, channel, outputDir, close };
  } catch (error) { await close(); throw error; }
}
