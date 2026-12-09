import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { encryptToken } from "../src/server/auth/token-crypto";
import { DirectBrowserConnections } from "../src/server/connections/direct-browser";
import { DirectBrowserControl } from "../src/server/connections/direct-browser-control";
import { browserRestoreData, DirectBrowserIdentity } from "../src/server/connections/direct-browser-identity";
import { UnknownBrowserRpcOutcome, type DirectBrowserRpcClient } from "../src/server/integrations/direct-browser-rpc";

const key = Buffer.alloc(32, 102).toString("base64"), appId = "a".repeat(32), owners: string[] = [];
const profile = { cookies: [{ name: "synthetic", value: "fixture-browser-cookie", domain: ".yandex.ru", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }], origins: [] };
let pool: Pool;
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterAll(async () => { if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); } });

async function fixture(options: { browserLogin?: string; originalLogin?: string; browserClientId?: number; expiresIn?: number } = {}) {
  const owner = randomUUID(), connection = randomUUID(), attempt = randomUUID(), flowId = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,false,now(),now())', [owner, `${owner}@example.test`]);
  const envelope = encryptToken(JSON.stringify({ accessToken: "fixture-original-token", expiresIn: 0 }), `${owner}:direct:tokens:${connection}`, key);
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'12345','fixture-owner','RUB','CLIENT','connected',$3,now())", [owner, connection, envelope]);
  let restored = false, activated = false;
  const providerCalls: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const target = String(url); providerCalls.push(target);
    if (target === "https://oauth.yandex.ru/token") {
      const body = new URLSearchParams(String(init?.body)); expect(body.get("client_id")).toBe(appId); expect(body.get("code_verifier")).toBe("v".repeat(43)); expect(body.get("code")).toBe("7654321");
      return Response.json({ token_type: "bearer", access_token: "fixture-browser-grant", expires_in: options.expiresIn ?? 3600, scope: "direct:api" });
    }
    expect(new URL(target).hostname).toBe("api.direct.yandex.com");
    const token = new Headers(init?.headers).get("Authorization");
    expect(["Bearer fixture-original-token", "Bearer fixture-browser-grant"]).toContain(token);
    return Response.json({ result: { Clients: [{ ClientId: token === "Bearer fixture-browser-grant" ? options.browserClientId ?? 12345 : 12345,
      Login: token === "Bearer fixture-browser-grant" ? options.browserLogin ?? "fixture-owner" : options.originalLogin ?? "fixture-owner", Currency: "RUB", Type: "CLIENT", Archived: "NO" }] } });
  });
  const call = vi.fn<DirectBrowserRpcClient["call"]>(async (_binding, command) => {
    switch (command.action) {
      case "start": return { state: "pending", manualInputAvailable: false, identityVerificationAvailable: true, identityVerified: false };
      case "finish": return restored ? { kind: "restored", flowId, oauthClientId: appId, storageState: profile }
        : { kind: "oauth", flowId, oauthClientId: appId, code: "7654321", verifier: "v".repeat(43), storageState: profile };
      case "activate": expect(command.flowId).toBe(flowId); activated = true; return { state: "connected", identityVerified: true };
      case "restore": expect(command.storageState).toEqual(profile); expect(Object.keys(command.storageState)).toEqual(["cookies", "origins"]); expect(command.flowId).toBe(flowId); restored = true; activated = false; return { state: "pending", manualInputAvailable: false, identityVerificationAvailable: true, identityVerified: false };
      case "disconnect": return { state: "disconnected" };
      case "status": return activated ? { state: "connected", identityVerified: true, manualInputAvailable: false, identityVerificationAvailable: false } : { state: "pending", manualInputAvailable: false, identityVerificationAvailable: true, identityVerified: false };
      default: throw Error("Unexpected fixture command");
    }
  });
  const store = new DirectBrowserConnections(pool, key), identity = new DirectBrowserIdentity(pool, { clientId: appId, clientSecret: "fixture-secret", encryptionKey: key }, fetcher);
  const control = new DirectBrowserControl(store, { call }, identity);
  await control.execute(owner, { action: "start", attemptId: attempt, consentVersion: "direct-browser-v1" });
  return { owner, attempt, connection, flowId, store, identity, control, call, fetcher, providerCalls, finish: () => control.execute(owner, { action: "finish", attemptId: attempt }) };
}
it("подтверждает обе идентичности через прямой API и сохраняет зашифрованный профиль", async () => {
  const f = await fixture(), result = await f.finish();
  expect(result).toMatchObject({ attemptId: f.attempt, state: "connected", verified: true, verificationAvailable: true });
  expect(f.providerCalls).toHaveLength(3); expect(f.call.mock.calls.map(c => c[1].action)).toEqual(["start", "finish", "activate"]);
  const privateState = await f.store.readUsableState(f.owner, f.attempt); expect(privateState).toMatchObject({ cookies: profile.cookies, shturmanBrowserIdentity: { flowId: f.flowId, accessToken: "fixture-browser-grant" } });
  const saved = (await pool.query("SELECT state_envelope FROM direct_browser_connections WHERE id=$1", [f.attempt])).rows[0].state_envelope as string;
  for (const secret of ["fixture-browser-cookie", "fixture-browser-grant", "7654321", "fixture-original-token"]) { expect(saved).not.toContain(secret); expect(JSON.stringify(result)).not.toContain(secret); }
  expect(JSON.stringify(await f.control.state(f.owner))).not.toContain("fixture-browser-grant");
});
it.each([{ browserLogin: "foreign-owner" }, { browserClientId: 99999 }, { originalLogin: "changed-owner" }])("отказывает несовпавшему кабинету $browserLogin $browserClientId $originalLogin", async options => {
  const f = await fixture(options); await expect(f.finish()).rejects.toMatchObject({ status: 409 });
  expect(await f.store.readUsableState(f.owner, f.attempt)).toBeNull(); expect(f.call.mock.calls.map(c => c[1].action)).not.toContain("activate");
});
it("восстанавливает только cookies и origins, заново читает оба API без повторной выдачи токена", async () => {
  const f = await fixture(); await f.finish(); const before = f.providerCalls.length;
  expect(await f.control.execute(f.owner, { action: "resume", attemptId: f.attempt })).toMatchObject({ state: "connected", verified: true });
  expect(f.providerCalls.slice(before)).toHaveLength(2); expect(f.providerCalls.filter(p => p === "https://oauth.yandex.ru/token")).toHaveLength(1);
  expect(f.call.mock.calls.slice(-3).map(c => c[1].action)).toEqual(["restore", "finish", "activate"]);
});
it("после потери ответа активации восстанавливает подтверждение без повторного обмена кода", async () => {
  const f = await fixture(), original = f.call.getMockImplementation()!; let lost = false;
  f.call.mockImplementation(async (binding, command) => { if (command.action === "activate" && !lost) { lost = true; throw new UnknownBrowserRpcOutcome(Date.now()); } return original(binding, command); });
  await expect(f.finish()).rejects.toBeInstanceOf(UnknownBrowserRpcOutcome); expect((await f.store.state(f.owner)).current?.status).toBe("connected");
  expect(await f.finish()).toMatchObject({ state: "connected", verified: true });
  expect(f.providerCalls.filter(p => p === "https://oauth.yandex.ru/token")).toHaveLength(1);
  expect((await pool.query("SELECT count(*)::int n FROM audit_events WHERE owner_id=$1 AND kind='direct_browser_connected'", [f.owner])).rows[0].n).toBe(1);
});
it("повторная смена разрешения перед сохранением отвергает прежнее подтверждение", async () => {
  const f = await fixture(), complete = f.store.completeFromVerifiedBrowser.bind(f.store);
  vi.spyOn(f.store, "completeFromVerifiedBrowser").mockImplementation(async (owner, id, proof) => {
    await pool.query("UPDATE direct_connections SET tokens_envelope='changed-credential' WHERE owner_id=$1", [owner]);
    return complete(owner, id, proof);
  });
  await expect(f.finish()).rejects.toMatchObject({ status: 409 }); expect(await f.store.readUsableState(f.owner, f.attempt)).toBeNull();
  expect(f.call.mock.calls.map(c => c[1].action)).not.toContain("activate");
});
it.each(["finish", "resume"] as const)("чужой %s не читает профиль, службу или API", async action => {
  const f = await fixture(), other = await fixture(); await f.finish(); const calls = other.providerCalls.length; other.call.mockClear();
  await expect(other.control.execute(other.owner, { action, attemptId: f.attempt })).rejects.toThrow();
  expect(other.call).not.toHaveBeenCalled(); expect(other.providerCalls).toHaveLength(calls);
});
it("подделка приложения в частном ответе отвергается до обмена кода", async () => {
  const f = await fixture(); f.call.mockResolvedValue({ kind: "oauth", flowId: f.flowId, oauthClientId: "b".repeat(32), code: "7654321", verifier: "v".repeat(43), storageState: profile });
  await expect(f.finish()).rejects.toMatchObject({ status: 409 }); expect(f.providerCalls).toHaveLength(0);
});
it("профиль или внутренние команды нельзя передать через пользовательскую форму", async () => {
  const f = await fixture(); f.call.mockClear();
  for (const value of [{ action: "finish", attemptId: f.attempt, proof: {} }, { action: "resume", attemptId: f.attempt, storageState: profile }, { action: "activate", attemptId: f.attempt, flowId: f.flowId }]) await expect(f.control.execute(f.owner, value)).rejects.toThrow();
  expect(f.call).not.toHaveBeenCalled(); expect(f.providerCalls).toHaveLength(0);
});
it("старый или повреждённый профиль нельзя восстановить", () => {
  for (const value of [profile, { ...profile, shturmanBrowserIdentity: { version: 1 } }, { ...profile, extra: "untrusted" }]) expect(() => browserRestoreData(value, appId)).toThrow();
});
it("сохранённый профиль не делает поддельный connected из службы достоверным", async () => {
  const f = await fixture(); f.call.mockResolvedValue({ state: "connected", identityVerified: true, manualInputAvailable: false, identityVerificationAvailable: false });
  await expect(f.control.execute(f.owner, { action: "status", attemptId: f.attempt })).rejects.toMatchObject({ status: 409 });
});
