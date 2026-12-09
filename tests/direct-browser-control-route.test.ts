import { createHmac, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { BrowserRpcReplayGuard, sealBrowserRpcEpoch, sealBrowserRpcResponse } from "../src/server/integrations/browser-rpc-protocol";

const app = "http://127.0.0.1:3100", secret = "browser-control-route-fixture-only-0000000000", token = randomUUID();
const owner = randomUUID(), attempt = randomUUID(), key = Buffer.alloc(32, 93).toString("base64"), rpcKey = Buffer.alloc(32, 94).toString("base64");
const cookie = `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`)}`;
let pool: Pool, applicationPool: Pool, server: Server, url: string;
let route: typeof import("../src/app/api/connections/direct/browser/route");
const calls: string[] = [];
beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: database, max: 4 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, owner]);
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'12345','fixture-owner','RUB','CLIENT','connected','fake-token-envelope',now())", [owner, randomUUID()]);
  vi.stubEnv("DATABASE_URL", database); vi.stubEnv("APP_URL", app); vi.stubEnv("AUTH_SECRET", secret); vi.stubEnv("TOKEN_ENCRYPTION_KEY", key);
  vi.stubEnv("YANDEX_LOGIN_CLIENT_ID", "fixture"); vi.stubEnv("YANDEX_LOGIN_CLIENT_SECRET", "fixture"); vi.stubEnv("BROWSER_RPC_URL", ""); vi.stubEnv("BROWSER_RPC_KEY", "");
  vi.stubEnv("YANDEX_DIRECT_CLIENT_ID", ""); vi.stubEnv("YANDEX_DIRECT_CLIENT_SECRET", "");
  route = await import("../src/app/api/connections/direct/browser/route"); applicationPool = (await import("../src/server/db")).getPool();
  const epoch = randomUUID(), guard = new BrowserRpcReplayGuard(rpcKey, 100, epoch);
  server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json"); const target = new URL(req.url!, "http://localhost");
    if (target.pathname === "/epoch") { res.end(JSON.stringify(sealBrowserRpcEpoch(target.searchParams.get("challenge")!, rpcKey, Date.now(), epoch))); return; }
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const request = guard.accept(JSON.parse(Buffer.concat(chunks).toString("utf8"))); calls.push(request.command.action);
    const result = request.command.action === "disconnect" ? { state: "disconnected" } : { state: "pending", manualInputAvailable: true, identityVerificationAvailable: false };
    res.end(JSON.stringify(sealBrowserRpcResponse(request, { ok: true, value: result }, rpcKey)));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw Error("Own fixture server unavailable"); url = `http://127.0.0.1:${address.port}`;
}, 120000);
afterAll(async () => {
  try { await pool?.query('DELETE FROM "user" WHERE id=$1', [owner]); }
  finally {
    server?.closeAllConnections(); if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await pool?.end(); await applicationPool?.end(); delete (globalThis as typeof globalThis & { shturmanPool?: Pool }).shturmanPool; vi.unstubAllEnvs();
  }
});
function get(auth = true, search = "") { return new Request(`${app}/api/connections/direct/browser${search}`, { headers: auth ? { Cookie: cookie } : {} }); }
function post(value: unknown, origin = app, auth = true, contentType = "application/json") {
  return new Request(`${app}/api/connections/direct/browser`, { method: "POST", headers: { Origin: origin, "Content-Type": contentType, ...(auth ? { Cookie: cookie } : {}) }, body: JSON.stringify(value) });
}
const start = () => ({ action: "start", attemptId: attempt, consentVersion: "direct-browser-v1" });
it("требует настоящий подписанный вход для чтения и команды", async () => {
  expect((await route.GET(get(false))).status).toBe(401); expect((await route.POST(post(start(), app, false))).status).toBe(401); expect(calls).toHaveLength(0);
});
it("закрывает неверный источник, тип, объём и неизвестные поля", async () => {
  expect((await route.POST(post(start(), "https://foreign.example"))).status).toBe(403);
  expect((await route.POST(post(start(), app, true, "text/plain"))).status).toBe(415);
  expect((await route.POST(post({ ...start(), extra: "x".repeat(17000) }))).status).toBe(413);
  expect((await route.POST(post({ ...start(), owner: "foreign-owner" }))).status).toBe(400);
  expect((await route.GET(get(true, "?attemptId=foreign"))).status).toBe(400);
  expect(calls).toHaveLength(0);
});
it("без службы чтение не изменяет базу, а запуск недоступен", async () => {
  const response = await route.GET(get()); expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ configured: false, verificationAvailable: false, current: null, history: [] });
  expect((await route.POST(post(start()))).status).toBe(503);
  expect((await pool.query("SELECT count(*)::int AS n FROM direct_browser_connections WHERE owner_id=$1", [owner])).rows[0].n).toBe(0); expect(calls).toHaveLength(0);
});
it("полный запрос идёт по настоящему шифрованному HTTP, но не подтверждает кабинет", async () => {
  vi.stubEnv("BROWSER_RPC_URL", url); vi.stubEnv("BROWSER_RPC_KEY", rpcKey);
  const response = await route.POST(post(start())); expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ attemptId: attempt, state: "pending", manualInputAvailable: true, verificationAvailable: false });
  expect(calls).toEqual(["start"]);
  const before = calls.length, read = await route.GET(get()); expect(read.status).toBe(200);
  expect((await read.json()).current).toMatchObject({ id: attempt, status: "pending" }); expect(calls).toHaveLength(before);
  expect((await route.POST(post({ action: "finish", attemptId: attempt }))).status).toBe(409); expect(calls).toHaveLength(before);
});
it("все ответы, включая ошибки, защищены от кэша и встраивания", async () => {
  for (const response of [await route.GET(get()), await route.GET(get(false)), await route.POST(post({ action: "finish", attemptId: attempt }))]) {
    expect(response.headers.get("Cache-Control")).toBe("no-store, private");
    expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
    const text = await response.text(); expect(text).not.toContain(rpcKey); expect(text).not.toContain("fake-token-envelope"); expect(text).not.toContain(url);
  }
});
it("подтверждённое закрытие отзывает свою попытку", async () => {
  const response = await route.POST(post({ action: "disconnect", attemptId: attempt })); expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ localRevoked: true, browserClosed: true }); expect(calls.at(-1)).toBe("disconnect");
  expect((await pool.query("SELECT status,state_envelope FROM direct_browser_connections WHERE id=$1", [attempt])).rows[0]).toEqual({ status: "revoked", state_envelope: null });
});
it("ошибка настройки службы не мешает локальной отмене", async () => {
  const next = randomUUID();
  const { DirectBrowserConnections } = await import("../src/server/connections/direct-browser");
  const store = new DirectBrowserConnections(pool, key); await store.begin(owner, next, "direct-browser-v1");
  vi.stubEnv("BROWSER_RPC_KEY", "invalid-key"); const before = calls.length;
  const response = await route.POST(post({ action: "disconnect", attemptId: next }));
  expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ browserClosed: false, localRevoked: true });
  expect(calls).toHaveLength(before); expect((await store.state(owner)).current).toBeNull();
});
