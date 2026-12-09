import { isAbsolute } from "node:path";
import { createConnection } from "@playwright/mcp";

const permittedTools = new Set(["browser_navigate", "browser_snapshot", "browser_click", "browser_type", "browser_press_key", "browser_take_screenshot"]);

const claimedContexts = new WeakSet();

// An in-process MCP transport. No listening port, process profile or shared session.
export async function openBrowserMcp(context, { outputDir, allowedOrigins, snapshotMode = 'full' } = {}) {
  if (!context || typeof context.pages !== "function" || !isAbsolute(outputDir ?? "") || !Array.isArray(allowedOrigins) || !allowedOrigins.length) {
    throw new Error("Неверные настройки браузерного соединения");
  }
  if (!['full','none'].includes(snapshotMode)) throw new Error('Неверный режим чтения страницы');
  const origins = new Set(allowedOrigins.map(origin => {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.origin !== origin || url.username || url.password) throw new Error("Неверные настройки браузерного соединения");
    return origin;
  }));
  if (claimedContexts.has(context)) throw new Error("Нужен отдельный браузерный контекст");
  claimedContexts.add(context);
  const networkGuard = async route => {
    const url = new URL(route.request().url());
    if (url.protocol === "https:" && origins.has(url.origin)) await route.fallback();
    else await route.abort("blockedbyclient");
  };
  let server;
  let closed = false, busy = false, nextId = 0;
  const waiting = new Map();
  const secrets = Object.create(null), secretNames = new Map();
  const protectValue = value => {
    if (typeof value !== 'string' || value.length > 4096) throw new Error('Неверные данные защищённого ввода');
    if (!value) return undefined;
    if (secretNames.has(value)) return secretNames.get(value);
    if (secretNames.size >= 256) throw new Error('Лимит защищённого ввода исчерпан. Подключите браузер заново');
    let number = secretNames.size, suffix = '';
    do { suffix = String.fromCharCode(65 + number % 26) + suffix; number = Math.floor(number / 26) - 1; } while (number >= 0);
    const name = 'SHTURMANINPUT' + suffix; secretNames.set(value, name);
    // Longest values first: a previous short input must not expose the suffix of a new value.
    for (const key of Object.keys(secrets)) delete secrets[key];
    for (const [text, id] of [...secretNames].sort((a, b) => b[0].length - a[0].length)) secrets[id] = text;
    return name;
  };
  const transport = {
    onmessage: undefined,
    async start() {},
    async close() {},
    async send(message) {
      const request = waiting.get(message.id);
      if (!request) return;
      waiting.delete(message.id); clearTimeout(request.timer);
      if (message.error) request.reject(new Error("Браузер не выполнил команду"));
      else request.resolve(message.result);
    },
  };
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const request of waiting.values()) { clearTimeout(request.timer); request.reject(new Error("Соединение с браузером закрыто")); }
    waiting.clear();
    try { await context.close(); }
    finally { await server?.close(); }
  };
  const request = (method, params) => new Promise((resolve, reject) => {
    if (closed) { reject(new Error("Соединение с браузером закрыто")); return; }
    const id = ++nextId;
    const timer = setTimeout(() => {
      waiting.delete(id); reject(new Error("Браузер не ответил вовремя. Результат действия неизвестен"));
      void close().catch(() => {});
    }, 20000);
    waiting.set(id, { resolve, reject, timer });
    try { transport.onmessage({ jsonrpc: "2.0", id, method, params }); }
    catch { waiting.delete(id); clearTimeout(timer); reject(new Error("Браузер не выполнил команду")); }
  });
  try {
    await context.route("**/*", networkGuard);
    server = await createConnection({
      browser: { browserName: "chromium", isolated: false },
      capabilities: ["core"],
      outputDir,
      outputMaxSize: 8 * 1024 * 1024,
      saveSession: false,
      snapshot: { mode: snapshotMode },
      secrets,
      redactUrlParams: ['access_token', 'code', 'state', 'retpath', 'backpath', 'login', 'email', 'phone', 'session', 'token', 'password'],
      ignoreRoots: true,
      allowUnrestrictedFileAccess: false,
      console: { level: "error" },
      codegen: "none",
      timeouts: { action: 5000, navigation: 10000, idle: 0 },
    }, async () => context);
    await server.connect(transport);
    await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "shturman-browser", version: "0.1.0" } });
    transport.onmessage({ jsonrpc: "2.0", method: "notifications/initialized" });
    const discovered = await request("tools/list", {});
    const tools = Object.freeze(discovered.tools.map(tool => tool.name).filter(name => permittedTools.has(name)));
    return {
      tools,
      protectValue,
      async call(name, args) {
        if (closed) throw new Error("Соединение с браузером закрыто");
        if (!tools.includes(name)) throw new Error("Команда браузера недоступна");
        if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Неверные параметры команды");
        let encoded;
        try { encoded = JSON.stringify(args); } catch { throw new Error("Неверные параметры команды"); }
        if (Buffer.byteLength(encoded, "utf8") > 16384) throw new Error("Неверные параметры команды");
        const payload = JSON.parse(encoded);
        if (!payload || typeof payload !== "object" || Array.isArray(payload) || ["filename", "fileName", "path", "paths"].some(key => Object.hasOwn(payload, key))) throw new Error("Неверные параметры команды");
        if (name === "browser_navigate") {
          let url;
          try { url = new URL(payload.url); } catch { throw new Error("Адрес браузера не разрешён"); }
          if (url.protocol !== "https:" || !origins.has(url.origin) || url.username || url.password) throw new Error("Адрес браузера не разрешён");
        }
        if (busy) throw new Error("Браузер занят. Дождитесь текущего действия");
        if (name === 'browser_type' && typeof payload.text === 'string' && payload.text) {
          const original = payload.text;
          const secretName = protectValue(original);
          const aliases = [original.trim(), original.toLowerCase()];
          try { aliases.push(encodeURIComponent(original)); } catch { /* Invalid Unicode still stays protected as its original value. */ }
          for (const alias of aliases) if (alias.length <= 4096) protectValue(alias);
          payload.text = secretName;
        }
        busy = true;
        try { return await request("tools/call", { name, arguments: payload }); }
        finally { busy = false; }
      },
      close,
    };
  } catch (error) {
    await close(); throw error;
  }
}
