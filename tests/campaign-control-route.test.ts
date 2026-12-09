import { createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { campaignControlFixture } from "./helpers/campaign-control-fixture";
import { draftConfig } from "./helpers/financial-draft-fixture";

const app = "http://127.0.0.1:3100", secret = "control-route-fixture-not-production-000000000", owners: string[] = [];
let pool: Pool, applicationPool: Pool, handlers: typeof import("../src/app/api/campaigns/control/route");
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 3 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
});
afterEach(async () => {
  await applicationPool?.end(); delete (globalThis as typeof globalThis & { shturmanPool?: Pool }).shturmanPool;
  await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]);
  vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules();
});
afterAll(async () => { await pool?.end(); });

async function setup() {
  const f = await campaignControlFixture(pool, owners), token = randomUUID();
  vi.stubEnv("DATABASE_URL", process.env.TEST_DATABASE_URL!); vi.stubEnv("APP_URL", app); vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("YANDEX_LOGIN_CLIENT_ID", "fixture"); vi.stubEnv("YANDEX_LOGIN_CLIENT_SECRET", "fixture-not-real");
  vi.stubEnv("YANDEX_DIRECT_CLIENT_ID", draftConfig.clientId); vi.stubEnv("YANDEX_DIRECT_CLIENT_SECRET", draftConfig.clientSecret);
  vi.stubEnv("TOKEN_ENCRYPTION_KEY", draftConfig.encryptionKey);
  vi.stubGlobal("fetch", f.fetcher);
  await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, f.owner]);
  handlers = await import("../src/app/api/campaigns/control/route"); applicationPool = (await import("../src/server/db")).getPool();
  const cookie = `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`)}`;
  const request = (method: "GET" | "POST", body?: unknown, authenticated = true, origin = app, query = "") => new Request(`${app}/api/campaigns/control${query}`, {
    method, headers: { Origin: origin, "Content-Type": "application/json", ...(authenticated ? { Cookie: cookie } : {}) },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
  return { ...f, request };
}
it("requires a session and same-site write, without contacting the provider", async () => {
  const f = await setup(), body = { action: "stop", executionId: f.executionId, campaignId: f.campaignId, operationId: randomUUID() };
  expect((await handlers.GET(f.request("GET", undefined, false, app, `?businessId=${f.businessId}`))).status).toBe(401);
  expect((await handlers.POST(f.request("POST", body, false))).status).toBe(401);
  expect((await handlers.POST(f.request("POST", body, true, "https://foreign.example.test"))).status).toBe(403);
  expect(f.mutations).toEqual([]);
});
it("reads only the owner's data and rejects duplicate or extra query fields", async () => {
  const f = await setup();
  const response = await handlers.GET(f.request("GET", undefined, true, app, `?businessId=${f.businessId}`));
  expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
  const data = await response.json(); expect(data.targets).toHaveLength(1); expect(data.targets[0].businessId).toBe(f.businessId);
  for (const query of [`?businessId=${f.businessId}&businessId=${f.businessId}`, `?businessId=${f.businessId}&owner=foreign`]) {
    expect((await handlers.GET(f.request("GET", undefined, true, app, query))).status).toBe(400);
  }
  expect((await (await handlers.GET(f.request("GET", undefined, true, app, `?businessId=${randomUUID()}`))).json()).targets).toEqual([]);
});
it("saves stop as a durable command and never mutates the provider inside HTTP handling", async () => {
  const f = await setup();
  const launch = await f.worker.prepare(f.owner, { operationId: randomUUID(), executionId: f.executionId, campaignId: f.campaignId, kind: "launch", explanation: "Fixture launch" });
  await f.worker.run(f.owner, launch.id); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  const body = { action: "stop", executionId: f.executionId, campaignId: f.campaignId, operationId: randomUUID() };
  const response = await handlers.POST(f.request("POST", body)); expect(response.status).toBe(202);
  const operation = (await response.json()).operation; expect(operation.kind).toBe("stop"); expect(operation.state).toBe("prepared");
  expect(f.mutations.map(m => m.method)).toEqual(["resume"]);
  expect((await (await handlers.POST(f.request("POST", body))).json()).operation.id).toBe(operation.id);
  expect((await f.worker.run(f.owner, operation.id)).state).toBe("verified");
  expect(f.mutations.map(m => m.method)).toEqual(["resume", "suspend"]);
});
it("rejects arbitrary provider commands, unknown executions and foreign records", async () => {
  const f = await setup(), body = { action: "stop", executionId: f.executionId, campaignId: f.campaignId, operationId: randomUUID() };
  expect((await handlers.POST(f.request("POST", { ...body, targetSpendLimitMicros: 999999999 }))).status).toBe(400);
  expect((await handlers.POST(f.request("POST", body, true, app, "?owner=foreign"))).status).toBe(400);
  expect((await handlers.POST(f.request("POST", { ...body, executionId: randomUUID() }))).status).toBe(404);
  expect((await handlers.GET(f.request("GET", undefined, true, app, `?id=${randomUUID()}`))).status).toBe(404);
  expect(f.mutations).toEqual([]);
});
