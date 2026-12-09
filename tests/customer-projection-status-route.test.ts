import { createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { projectionStatusFixture } from "./helpers/projection-status-fixture";

const appURL = "http://127.0.0.1:3100", secret = "projection-status-route-no-provider-0000000", token = randomUUID(), owners: string[] = [], key = Buffer.alloc(32, 42).toString("base64");
const cookie = `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`)}`;
let pool: Pool, applicationPool: Pool, f: Awaited<ReturnType<typeof projectionStatusFixture>>, handlers: typeof import("../src/app/api/analytics/customer-projection-status/route");
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL; if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 3 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
  vi.stubEnv("DATABASE_URL", url); vi.stubEnv("APP_URL", appURL); vi.stubEnv("AUTH_SECRET", secret); vi.stubEnv("TOKEN_ENCRYPTION_KEY", key);
  vi.stubEnv("YANDEX_LOGIN_CLIENT_ID", "fixture-no-provider"); vi.stubEnv("YANDEX_LOGIN_CLIENT_SECRET", "fixture-no-provider");
  handlers = await import("../src/app/api/analytics/customer-projection-status/route"); applicationPool = (await import("../src/server/db")).getPool();
  f = await projectionStatusFixture(pool, owners, key);
  await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, f.owner]);
}, 120000);
afterAll(async () => {
  try { await pool?.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); }
  finally { await pool?.end(); await applicationPool?.end(); delete (globalThis as typeof globalThis & { shturmanPool?: Pool }).shturmanPool; vi.unstubAllEnvs(); }
});
function request(extra = "", auth = true) {
  return new Request(`${appURL}/api/analytics/customer-projection-status?${new URLSearchParams({ businessId: f.business, personId: f.personId, testMode: "false" })}${extra}`, { headers: auth ? { Cookie: cookie } : {} });
}
it("требует настоящую подписанную сессию", async () => {
  expect((await handlers.GET(request("", false))).status).toBe(401);
  const forged = request(); forged.headers.set("Cookie", "better-auth.session_token=forged.signature"); expect((await handlers.GET(forged)).status).toBe(401);
});
it("возвращает только безопасное состояние без кэширования и без записи", async () => {
  const before = (await pool.query("SELECT count(*) FROM jobs WHERE owner_id=$1", [f.owner])).rows[0].count;
  const result = await handlers.GET(request()); expect(result.status).toBe(200); expect(result.headers.get("Cache-Control")).toBe("no-store");
  const data = await result.json(); expect(data).toMatchObject({ businessId: f.business, personId: f.personId, state: "waiting", attribution: "unknown" });
  expect(JSON.stringify(data)).not.toMatch(/9007199254740993|envelope|tokens|owner_id|jobId/);
  expect((await pool.query("SELECT count(*) FROM jobs WHERE owner_id=$1", [f.owner])).rows[0].count).toBe(before);
});
it.each(["&owner=other", "&testMode=true", "&limit=1"])("отвергает лишний или повторный параметр %s", async extra => { expect((await handlers.GET(request(extra))).status).toBe(400); });
it("не даёт прочитать чужой бизнес или клиента", async () => {
  const other = await projectionStatusFixture(pool, owners, key);
  for (const patch of [{ businessId: other.business }, { personId: other.personId }, { testMode: "true" }]) {
    const url = new URL(request().url); for (const [k, v] of Object.entries(patch)) url.searchParams.set(k, v);
    expect((await handlers.GET(new Request(url, { headers: { Cookie: cookie } }))).status).toBe(404);
  }
});
