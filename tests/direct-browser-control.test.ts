import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { DirectBrowserConnections } from "../src/server/connections/direct-browser";
import { configuredBrowserRpc, DirectBrowserControl } from "../src/server/connections/direct-browser-control";
import { UnknownBrowserRpcOutcome } from "../src/server/integrations/direct-browser-rpc";

const key = Buffer.alloc(32, 92).toString("base64"), owners: string[] = [];
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=";
let pool: Pool;
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 4 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterAll(async () => { if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); } });
async function fixture(expired = false) {
  const owner = randomUUID(), attempt = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'12345','fixture-owner','RUB','CLIENT','connected','fake-token-envelope',now())", [owner, randomUUID()]);
  const store = new DirectBrowserConnections(pool, key);
  if (expired) await pool.query(`WITH stamp AS (SELECT clock_timestamp()-interval '11 minutes' AS at)
    INSERT INTO direct_browser_connections(id,owner_id,connection_id,connection_version,client_id,login,consent_version,consented_at,status,expires_at,created_at,updated_at)
    SELECT $1,d.owner_id,d.id,d.publication_version,d.client_id,d.login,'direct-browser-v1',at,'pending',at+interval '10 minutes',at,at FROM direct_connections d CROSS JOIN stamp WHERE d.owner_id=$2`, [attempt, owner]);
  const call = vi.fn<import("../src/server/integrations/direct-browser-rpc").DirectBrowserRpcClient["call"]>().mockResolvedValue({ state: "pending", manualInputAvailable: true, identityVerificationAvailable: false });
  const control = new DirectBrowserControl(store, { call });
  return { owner, attempt, store, call, control, start: () => control.execute(owner, { action: "start", attemptId: attempt, consentVersion: "direct-browser-v1" }) };
}
it("без службы не создаёт попытку, но разрешает локальную отмену", async () => {
  const f = await fixture(), control = new DirectBrowserControl(f.store);
  await expect(control.execute(f.owner, { action: "start", attemptId: f.attempt, consentVersion: "direct-browser-v1" })).rejects.toMatchObject({ status: 503 });
  expect((await f.store.state(f.owner)).history).toHaveLength(0);
  await f.store.begin(f.owner, f.attempt, "direct-browser-v1");
  expect(await control.execute(f.owner, { action: "disconnect", attemptId: f.attempt })).toMatchObject({ localRevoked: true, browserClosed: false });
});
it("передаёт только действующую принадлежность, не токены, и не утверждает подключение", async () => {
  const f = await fixture();
  expect(await f.start()).toEqual({ attemptId: f.attempt, state: "pending", manualInputAvailable: true, verificationAvailable: false });
  expect(f.call).toHaveBeenCalledOnce();
  expect(f.call.mock.calls[0]![0]).toMatchObject({ owner: f.owner, attemptId: f.attempt, login: "fixture-owner", clientId: "12345" });
  expect(JSON.stringify(f.call.mock.calls)).not.toContain("fake-token-envelope");
  expect((await f.store.state(f.owner)).current?.status).toBe("pending");
});
it.each([
  { value: { owner: "foreign-owner" } }, { value: { consentVersion: "wrong" } }, { value: { state: { cookies: [] } } }, { value: { url: "https://evil.example" } },
])("строго отвергает посторонние поля начала $value", async ({ value }) => {
  const f = await fixture();
  await expect(f.control.execute(f.owner, { action: "start", attemptId: f.attempt, consentVersion: "direct-browser-v1", ...value })).rejects.toThrow();
  expect(f.call).not.toHaveBeenCalled(); expect((await f.store.state(f.owner)).history).toHaveLength(0);
});
it.each([
  { result: { state: "connected", manualInputAvailable: false, identityVerificationAvailable: false } },
  { result: { state: "pending", manualInputAvailable: true, identityVerificationAvailable: true } },
  { result: { state: "pending", manualInputAvailable: true, token: "must-not-leak" } },
])("не принимает неподтверждённое заявление службы $result", async ({ result }) => {
  const f = await fixture(); f.call.mockResolvedValue(result);
  await expect(f.start()).rejects.toMatchObject({ status: 502 });
  expect(f.call).toHaveBeenCalledOnce(); expect((await f.store.state(f.owner)).current?.status).toBe("pending");
});
it("finish не вызывает службу и не сохраняет неподтверждённый вход", async () => {
  const f = await fixture(); await f.start(); f.call.mockClear();
  await expect(f.control.execute(f.owner, { action: "finish", attemptId: f.attempt })).rejects.toMatchObject({ status: 409 });
  await expect(f.control.execute(f.owner, { action: "finish", attemptId: f.attempt, proof: { clientId: "12345" } })).rejects.toThrow();
  expect(f.call).not.toHaveBeenCalled(); expect(await f.store.readUsableState(f.owner, f.attempt)).toBeNull();
});
it.each(["status", "frame", "finish", "disconnect"] as const)("чужой %s не отправляет команду", async action => {
  const f = await fixture(), other = await fixture(); await f.start(); other.call.mockClear();
  await expect(other.control.execute(other.owner, { action, attemptId: f.attempt })).rejects.toThrow();
  expect(other.call).not.toHaveBeenCalled(); expect((await f.store.state(f.owner)).current?.status).toBe("pending");
});
it.each(["expired", "changed", "disconnected"])("состояние %s запрещает новую команду", async mode => {
  const f = await fixture(mode === "expired"); if (mode !== "expired") await f.start(); f.call.mockClear();
  if (mode === "changed") await pool.query("UPDATE direct_connections SET tokens_envelope='new-version' WHERE owner_id=$1", [f.owner]);
  else if (mode === "disconnected") await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]);
  if (mode === "expired") expect((await pool.query("SELECT expires_at<clock_timestamp() AS expired FROM direct_browser_connections WHERE id=$1", [f.attempt])).rows[0].expired).toBe(true);
  await expect(f.control.execute(f.owner, { action: "status", attemptId: f.attempt })).rejects.toMatchObject({ status: 409 });
  expect(f.call).not.toHaveBeenCalled();
});
it("не повторяет неизвестный ответ", async () => {
  const f = await fixture(); f.call.mockRejectedValue(new UnknownBrowserRpcOutcome(Date.now()));
  await expect(f.start()).rejects.toBeInstanceOf(UnknownBrowserRpcOutcome); expect(f.call).toHaveBeenCalledOnce();
  expect((await f.store.state(f.owner)).current?.status).toBe("pending");
});
it("физическое закрытие подтверждает отдельно от локального отзыва", async () => {
  const f = await fixture(); await f.start(); f.call.mockReset().mockResolvedValue({ state: "disconnected" });
  expect(await f.control.execute(f.owner, { action: "disconnect", attemptId: f.attempt })).toEqual({ attemptId: f.attempt, browserClosed: true, localRevoked: true, verificationAvailable: false });
  expect(f.call).toHaveBeenCalledOnce(); expect((await f.store.state(f.owner)).current).toBeNull();
});
it("неизвестное закрытие всё равно отзывает попытку, но не заявляет закрытый браузер", async () => {
  const f = await fixture(); await f.start(); f.call.mockReset().mockRejectedValue(new UnknownBrowserRpcOutcome(Date.now()));
  expect(await f.control.execute(f.owner, { action: "disconnect", attemptId: f.attempt })).toMatchObject({ browserClosed: false, localRevoked: true });
  expect(f.call).toHaveBeenCalledOnce(); expect((await f.store.state(f.owner)).current).toBeNull();
});
it("снимок сохраняет только определённые поля и PNG", async () => {
  const f = await fixture(); await f.start();
  const result = { frameId: randomUUID(), mimeType: "image/png", data: png, width: 1, height: 1, expiresAt: Date.now() + 5000, manualInputAvailable: true };
  f.call.mockResolvedValue(result);
  expect(await f.control.execute(f.owner, { action: "frame", attemptId: f.attempt })).toEqual({ ...result, attemptId: f.attempt, verificationAvailable: false });
});
it.each([
  { change: { width: 2049 } }, { change: { height: 2 } }, { change: { data: "AAAA" } }, { change: { data: png + "\n" } },
  { change: { mimeType: "image/svg+xml" } }, { change: { expiresAt: 1 } }, { change: { expiresAt: Date.now() + 3600000 } }, { change: { url: "https://secret.example" } },
])("отвергает неправильный снимок $change", async ({ change }) => {
  const f = await fixture(); await f.start();
  f.call.mockResolvedValue({ frameId: randomUUID(), mimeType: "image/png", data: png, width: 1, height: 1, expiresAt: Date.now() + 5000, manualInputAvailable: true, ...change });
  await expect(f.control.execute(f.owner, { action: "frame", attemptId: f.attempt })).rejects.toMatchObject({ status: 502 });
});
it.each([
  { input: { kind: "click", x: -1, y: 1 } }, { input: { kind: "type", text: "" } }, { input: { kind: "type", text: "x".repeat(4097) } },
  { input: { kind: "key", key: "Control+L" } }, { input: { kind: "click", x: 1, y: 1, url: "https://evil.example" } },
])("отвергает недопустимый ввод до команды", async ({ input }) => {
  const f = await fixture(); await f.start(); f.call.mockClear();
  await expect(f.control.execute(f.owner, { action: "input", attemptId: f.attempt, frameId: randomUUID(), input })).rejects.toThrow();
  expect(f.call).not.toHaveBeenCalled();
});
it("текст передаётся только как ограниченный ввод, без отражения в ответе", async () => {
  const f = await fixture(); await f.start(); f.call.mockClear(); const frameId = randomUUID();
  const response = await f.control.execute(f.owner, { action: "input", attemptId: f.attempt, frameId, input: { kind: "type", text: "private-fixture-input" } });
  expect(f.call.mock.calls[0]![1]).toEqual({ action: "input", frameId, input: { kind: "type", text: "private-fixture-input" } });
  expect(JSON.stringify(response)).not.toContain("private-fixture-input");
});
it("адрес и отдельный ключ доступны только из конфигурации", () => {
  expect(configuredBrowserRpc({})).toBeUndefined();
  for (const env of [{ BROWSER_RPC_URL: "http://worker" }, { BROWSER_RPC_KEY: key }, { BROWSER_RPC_URL: "http://worker", BROWSER_RPC_KEY: key, TOKEN_ENCRYPTION_KEY: key }]) expect(() => configuredBrowserRpc(env)).toThrow();
  expect(configuredBrowserRpc({ BROWSER_RPC_URL: "http://worker", BROWSER_RPC_KEY: key })).toBeDefined();
});
