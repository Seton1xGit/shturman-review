import { createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { financialDraftFixture } from "./helpers/financial-draft-fixture";

const appURL = "http://127.0.0.1:3100", secret = "preparation-route-fixture-no-real-provider-0000000", owners: string[] = [], token = randomUUID();
let pool: Pool, applicationPool: Pool, handlers: typeof import("../src/app/api/campaigns/preparation/route"), owner: string, planId: string, revision: number;
const cookie = `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`)}`;
beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate database required");
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-18T10:00:00Z"));
  pool = new Pool({ connectionString: database, max: 3 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
  vi.stubEnv("DATABASE_URL", database); vi.stubEnv("APP_URL", appURL); vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("YANDEX_LOGIN_CLIENT_ID", "fixture-no-real-provider"); vi.stubEnv("YANDEX_LOGIN_CLIENT_SECRET", "fixture-no-real-provider");
  handlers = await import("../src/app/api/campaigns/preparation/route");
  applicationPool = (await import("../src/server/db")).getPool();
  const f = await financialDraftFixture(pool, owners); owner = f.owner; planId = f.planId;
  revision = (await pool.query("SELECT revision FROM campaign_drafts WHERE id=$1", [f.draftId])).rows[0].revision;
  await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, owner]);
}, 120000);
afterAll(async () => {
  try { await pool?.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); }
  finally { await pool?.end(); await applicationPool?.end(); delete (globalThis as typeof globalThis & { shturmanPool?: Pool }).shturmanPool; vi.unstubAllEnvs(); vi.useRealTimers(); }
});

function request(method: "GET" | "POST", data?: Record<string, unknown>, authenticated = true, origin = appURL) {
  const fields: Record<string, string> = { Origin: origin, "Content-Type": "application/json" }; if (authenticated) fields.Cookie = cookie;
  return new Request(`${appURL}/api/campaigns/preparation${method === "GET" ? `?${new URLSearchParams(Object.entries(data ?? { planId }).map(([key, value]) => [key, String(value)]))}` : ""}`,
    { method, headers: fields, ...(method === "POST" ? { body: JSON.stringify(data ?? { action: "prepare", planId, expectedDraftRevision: revision, operationId: randomUUID() }) } : {}) });
}

it.each(["GET", "POST"] as const)("требует настоящий вход: %s", async method => { expect((await handlers[method](request(method, undefined, false))).status).toBe(401); });
it("отвергает поддельную подпись", async () => {
  const input = request("GET"); input.headers.set("Cookie", "better-auth.session_token=forged.signature");
  expect((await handlers.GET(input)).status).toBe(401);
});
it("чтение не создаёт задачу и не раскрывает расчёт", async () => {
  const response = await handlers.GET(request("GET")); expect(response.status).toBe(200); expect(response.headers.get("Cache-Control")).toBe("no-store");
  const value = await response.json(); expect(value).toMatchObject({ preparation: { id: null, state: "not_started", canSpend: false } });
  expect(JSON.stringify(value)).not.toContain("snapshot");
  expect((await pool.query("SELECT count(*)::int count FROM campaign_preparations WHERE owner_id=$1", [owner])).rows[0].count).toBe(0);
});
it("запрещает POST с другого сайта", async () => { expect((await handlers.POST(request("POST", undefined, true, "https://foreign.example"))).status).toBe(403); });
it.each(["GET", "POST"] as const)("не выдаёт чужой бюджет: %s", async method => {
  expect((await handlers[method](request(method, method === "GET" ? { planId: randomUUID() } : { action: "prepare", planId: randomUUID(), expectedDraftRevision: 1, operationId: randomUUID() }))).status).toBe(404);
});
it("отвергает лишние и повторённые поля", async () => {
  expect((await handlers.GET(request("GET", { planId, owner: "other" }))).status).toBe(400);
  const input = request("GET"); expect((await handlers.GET(new Request(`${input.url}&planId=${planId}`, { headers: input.headers }))).status).toBe(400);
  expect((await handlers.POST(request("POST", { action: "prepare", planId, expectedDraftRevision: revision, operationId: randomUUID(), campaigns: [] }))).status).toBe(400);
});
it("принимает подготовку и повтор возвращает то же намерение", async () => {
  const data = { action: "prepare", planId, expectedDraftRevision: revision, operationId: randomUUID() };
  const first = await handlers.POST(request("POST", data)), second = await handlers.POST(request("POST", data));
  expect(first.status).toBe(202); expect(second.status).toBe(202);
  const a = await first.json(), b = await second.json(); expect(a.preparation.id).toBe(b.preparation.id); expect(a.preparation.state).toBe("queued");
  expect((await pool.query("SELECT count(*)::int count FROM jobs WHERE owner_id=$1 AND kind='campaign_prepare'", [owner])).rows[0].count).toBe(1);
});
