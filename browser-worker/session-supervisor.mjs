import { stopDesktop } from './desktop-client.mjs';
import { fork } from 'node:child_process';
import { readdir, readFile, stat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join, resolve, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const failure = error => ({ ok: false, error });
const sourceKey = b => JSON.stringify([b.owner, b.attemptId, b.connectionId, b.connectionVersion, b.clientId, b.login, b.expiresAt]);
const sourceIdentity = b => JSON.stringify([b.owner, b.attemptId, b.connectionId, b.connectionVersion, b.clientId, b.login]);

async function containerProcesses() {
  const found = new Map();
  for (const entry of await readdir('/proc')) {
    if (!/^[0-9]+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      if ((await stat(`/proc/${entry}`)).uid !== process.getuid()) continue;
      const raw = await readFile(`/proc/${entry}/stat`, 'utf8');
      const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
      if (fields[0] !== 'Z' && fields[0] !== 'X') found.set(`${entry}:${fields[19]}`, Number(entry));
    } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error; }
  }
  return found;
}

async function removeSessionDirectory(directory) {
  const target = resolve(directory), parent = resolve(tmpdir());
  if (dirname(target) !== parent || !/^shturman-browser-session-[A-Za-z0-9]+$/.test(basename(target))) throw Error('Invalid temporary browser directory');
  try { if (await realpath(target) !== target) throw Error('Unexpected temporary browser directory'); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  await rm(target, { recursive: true });
}

export class SessionSupervisor {
  #session; #busy = false; #closed = false; #poisoned = false; #lastNow = 0;
  #childUrl; #idleMs; #maxSessionMs; #fatal; #baseline; #desktopKey;
  constructor({ childUrl = new URL('./session-child.mjs', import.meta.url), idleMs = 120000, maxSessionMs = 600000, onFatal = () => {}, desktopKey } = {}) {
    if (process.platform !== 'linux' || process.getuid() === 0 || !['docker-init', 'tini'].includes(readFileSync('/proc/1/comm', 'utf8').trim()) || childUrl.protocol !== 'file:' || !Number.isSafeInteger(idleMs) || idleMs < 100 || idleMs > 120000 || !Number.isSafeInteger(maxSessionMs) || maxSessionMs < 1000 || maxSessionMs > 600000) throw Error('Invalid browser supervisor configuration');
    if (process.env.BROWSER_DESKTOP_URL && desktopKey?.asymmetricKeyType !== 'ed25519') throw Error('Desktop signing key is not configured');
    this.#desktopKey = desktopKey;
    this.#childUrl = childUrl; this.#idleMs = idleMs; this.#maxSessionMs = maxSessionMs; this.#fatal = onFatal;
  }
  async #stop(session) {
    if (!session) return;
    if (session.stopping) return session.stopping;
    clearTimeout(session.timer);
    // This container is exclusively reserved for one browser. Chromium creates its
    // own process groups and can be reparented to init when the Node child crashes.
    // Stop all new same-user processes, preserving the startup baseline by PID AND
    // kernel start time. A process-group kill alone would leave Chromium alive.
    session.stopping = (async () => {
      const until = performance.now() + 800;
      for (;;) {
        const processes = [...await containerProcesses()].filter(([id]) => !this.#baseline.has(id));
        if (!processes.length) break;
        if (performance.now() >= until) throw Error('Executor did not stop');
        for (const [, pid] of processes) {
          try { process.kill(pid, 'SIGSTOP'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
        }
        for (const [, pid] of processes) {
          try { process.kill(pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
        }
        await sleep(10);
      }
      if (session.child.exitCode === null && session.child.signalCode === null) await Promise.race([session.exited, sleep(100)]);
      if(session.desktopBinding) await stopDesktop({url:process.env.BROWSER_DESKTOP_URL,key:this.#desktopKey,binding:session.desktopBinding});
      await removeSessionDirectory(session.tempDirectory);
      if (this.#session === session) this.#session = undefined;
    })().catch(() => {
      this.#poisoned = true; this.#fatal(); throw Error('Browser executor stop is unconfirmed');
    });
    return session.stopping;
  }
  #arm(session) {
    clearTimeout(session.timer);
    const remaining = Math.min(this.#idleMs, session.expiresAt - Date.now(), session.monotonicEnd - performance.now());
    session.timer = setTimeout(() => { void this.#stop(session).catch(() => {}); }, Math.max(0, remaining));
    session.timer.unref();
  }
  async #spawn(binding, desktop = false) {
    const tempDirectory = await mkdtemp(join(tmpdir(), 'shturman-browser-session-'));
    const env = { NODE_ENV: 'production', TMPDIR: tempDirectory, XDG_CACHE_HOME: join(tempDirectory, 'cache') };
    for (const name of ['PATH', 'HOME', 'PLAYWRIGHT_BROWSERS_PATH', 'YANDEX_DIRECT_CLIENT_ID']) if (process.env[name]) env[name] = process.env[name];
    if (desktop) {
      env.BROWSER_DESKTOP_URL = process.env.BROWSER_DESKTOP_URL;
      env.DESKTOP_SIGNING_KEY = this.#desktopKey.export({format:'der',type:'pkcs8'}).toString('base64');
    }
    let child;
    try { child = fork(fileURLToPath(this.#childUrl), [], { detached: true, env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }); }
    catch (error) { await removeSessionDirectory(tempDirectory); throw error; }
    const session = { child, tempDirectory, desktopBinding: desktop ? {...binding} : undefined, key: sourceKey(binding), identity: sourceIdentity(binding), expiresAt: binding.expiresAt, monotonicEnd: performance.now() + Math.min(this.#maxSessionMs, binding.expiresAt - Date.now()) };
    session.exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
    child.on('error', () => {});
    child.once('exit', () => { void this.#stop(session).catch(() => {}); });
    this.#session = session; this.#arm(session); return session;
  }
  async execute(request) {
    if (this.#closed || this.#poisoned) return failure('unavailable');
    if (this.#busy) return failure('busy');
    const now = Date.now();
    if (now < this.#lastNow) { this.#closed = true; await this.#stop(this.#session); return failure('unavailable'); }
    this.#lastNow = now;
    const deadline = Math.min(request.wire.expiresAt, request.binding.expiresAt);
    // Reserve a full second to kill the process group before the signed deadline.
    const reserve = process.env.BROWSER_DESKTOP_URL ? 3000 : 1000;
    const budget = deadline - now - reserve;
    if (budget <= 0) return failure('expired');
    this.#busy = true;
    let session;
    try {
      session = this.#session;
      if (session && (session.expiresAt <= now || session.monotonicEnd <= performance.now() || session.stopping)) { await this.#stop(session); session = undefined; }
      const sameIdentity = session && session.identity === sourceIdentity(request.binding);
      if (session && session.key !== sourceKey(request.binding) && !(sameIdentity && ['activate', 'restore'].includes(request.command.action))) return failure('identity_mismatch');
      if (session && request.command.action === 'restore') { await this.#stop(session); session = undefined; }
      if (request.command.action === 'disconnect') { await this.#stop(session); return { ok: true, value: { state: 'disconnected' } }; }
      if (!session && !['start', 'restore'].includes(request.command.action)) return failure('unavailable');
      if (!session) {
        this.#baseline = await containerProcesses();
        if (Date.now() >= deadline - reserve) return failure('expired');
        session = await this.#spawn(request.binding, request.command.action === 'start' && Boolean(process.env.BROWSER_DESKTOP_URL));
      }
      if (session.stopping) return failure('unavailable');
      clearTimeout(session.timer);
      const outcome = await new Promise(resolve => {
        let settled = false;
        const done = value => {
          if (settled) return; settled = true; clearTimeout(timer);
          session.child.off('message', message); session.child.off('exit', lost); session.child.off('error', lost);
          resolve(value);
        };
        const lost = () => done(failure('unknown_outcome'));
        const message = value => {
          if (!value || value.id !== request.wire.id || !value.outcome) return;
          try {
            if (Buffer.byteLength(JSON.stringify(value)) > 2 * 1024 * 1024) return lost();
            done(value.outcome);
          } catch { lost(); }
        };
        const timer = setTimeout(lost, Math.max(1, Math.min(budget, deadline - Date.now() - reserve, session.monotonicEnd - performance.now() - reserve)));
        session.child.on('message', message); session.child.once('exit', lost); session.child.once('error', lost);
        try { session.child.send({ id: request.wire.id, binding: request.binding, command: request.command, deadline }, error => { if (error) lost(); }); } catch { lost(); }
      });
      if (outcome.ok === false && outcome.error === 'invalid_input' && Date.now() < deadline - reserve && !session.stopping) { this.#arm(session); return outcome; }
      if (outcome.ok !== true || Date.now() >= deadline - reserve || session.stopping) { await this.#stop(session); return failure('unknown_outcome'); }
      if (request.command.action === 'activate') {
        if (outcome.value?.state !== 'connected' || outcome.value?.identityVerified !== true) { await this.#stop(session); return failure('unknown_outcome'); }
        session.key = sourceKey(request.binding); session.expiresAt = request.binding.expiresAt;
      }
      this.#arm(session); return outcome;
    } catch { return failure('unknown_outcome'); }
    finally { this.#busy = false; }
  }
  async cancel(binding) { if (this.#session?.key === sourceKey(binding)) await this.#stop(this.#session); }
  async close() { this.#closed = true; await this.#stop(this.#session); }
}
