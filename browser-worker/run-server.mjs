import { desktopSigningKey } from './desktop-capability.mjs';
import { readFile } from 'node:fs/promises';
import { createBrowserServer } from './server.mjs';
import { SessionSupervisor } from './session-supervisor.mjs';

// Without a container init process, orphaned Chromium children could outlive Node.
const init = (await readFile('/proc/1/comm', 'utf8')).trim();
if (process.getuid() === 0 || !['docker-init', 'tini'].includes(init)) throw Error('Browser service requires non-root and container init');
const key = process.env.BROWSER_RPC_KEY;
const desktopKey = process.env.BROWSER_DESKTOP_URL ? desktopSigningKey(key) : undefined;
delete process.env.BROWSER_RPC_KEY;
const executor = new SessionSupervisor({ onFatal: () => process.exit(1), desktopKey });
const server = createBrowserServer({ key, executor, desktopUrl:process.env.BROWSER_DESKTOP_URL });
let stopping = false;
const stop = async () => {
  if (stopping) return; stopping = true;
  const watchdog = setTimeout(() => process.exit(1), process.env.BROWSER_DESKTOP_URL ? 3500 : 1500);
  server.closeAllConnections(); server.close();
  try { await executor.close(); clearTimeout(watchdog); process.exit(0); } catch { process.exit(1); }
};
process.on('SIGTERM', () => { void stop(); }); process.on('SIGINT', () => { void stop(); });
server.listen(3110, '0.0.0.0');
