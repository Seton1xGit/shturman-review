import { createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { createBusiness } from "../src/server/businesses/store";

const appURL = "http://127.0.0.1:3100", secret = "statistics-route-fixture-no-real-provider-0000000";
const owner = `statistics-route-${randomUUID()}`, token = randomUUID(), businessId = randomUUID();
let pool: Pool, handlers: typeof import("../src/app/api/statistics/direct/route"), applicationPool: Pool;
const period = { businessId, startsOn: "2026-11-01", endsOn: "2026-11-07" };
const cookie = `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`)}`;

beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: database, max: 2 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
  vi.stubEnv("DATABASE_URL", database); vi.stubEnv("APP_URL", appURL); vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("YANDEX_LOGIN_CLIENT_ID", "fixture-no-real-provider"); vi.stubEnv("YANDEX_LOGIN_CLIENT_SECRET", "fixture-no-real-provider");
  vi.stubEnv("YANDEX_DIRECT_CLIENT_ID", ""); vi.stubEnv("YANDEX_DIRECT_CLIENT_SECRET", "");
  handlers = await import("../src/app/api/statistics/direct/route");
  applicationPool = (await import("../src/server/db")).getPool();
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Route fixture\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, owner]);
  await createBusiness(pool, owner, { id: businessId, name: "Тестовый бизнес", services: "Йога для начинающих", city: "Екатеринбург", website: "https://example.test", offer: "Занятия по записи" });
}, 120000);

afterAll(async () => {
  try { await pool?.query('DELETE FROM "user" WHERE id=$1', [owner]); }
  finally { await pool?.end(); await applicationPool?.end(); delete (globalThis as typeof globalThis & { shturmanPool?: Pool }).shturmanPool; vi.unstubAllEnvs(); }
});

function request(method: "GET" | "POST", body: Record<string, string> = period, authenticated = true, origin = appURL) {
  const headers: Record<string, string> = { Origin: origin, "Content-Type": "application/json" };
  if (authenticated) headers.Cookie = cookie;
  return new Request(`${appURL}/api/statistics/direct${method === "GET" ? `?${new URLSearchParams(body)}` : ""}`, { method, headers, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
}

describe("Статистика через настоящую проверку сессии и отдельную базу", () => {
  it.each(["GET", "POST"] as const)("не пускает без входа: %s", async method => {
    expect((await handlers[method](request(method, period, false))).status).toBe(401);
  });
  it("не принимает поддельную подпись сессии", async () => {
    const input = request("GET"); input.headers.set("Cookie", "better-auth.session_token=forged.signature");
    expect((await handlers.GET(input)).status).toBe(401);
  });
  it("выдаёт собственный бизнес без вымышленных нулей и без создания отчёта", async () => {
    const response = await handlers.GET(request("GET"));
    expect(response.status).toBe(200); expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ statistics: { state: "blocked", snapshot: null, cycleId: null, canReleaseBudget: false } });
    expect((await pool.query("SELECT count(*) FROM direct_statistics_cycles WHERE owner_id=$1", [owner])).rows[0].count).toBe("0");
  });
  it.each(["GET", "POST"] as const)("не выдаёт чужой бизнес: %s", async method => {
    expect((await handlers[method](request(method, { ...period, businessId: randomUUID() }))).status).toBe(404);
  });
  it("запрещает изменение с другого сайта", async () => {
    expect((await handlers.POST(request("POST", period, true, "https://foreign.example"))).status).toBe(403);
  });
  it.each(["GET", "POST"] as const)("проверяет даты и отвергает переданный владельцем список кампаний: %s", async method => {
    expect((await handlers[method](request(method, { ...period, startsOn: "2026-11-31" }))).status).toBe(400);
    expect((await handlers[method](request(method, { ...period, campaignIds: "123" }))).status).toBe(400);
  });
  it("отвергает повтор поля периода в адресе", async () => {
    const input = request("GET");
    expect((await handlers.GET(new Request(`${input.url}&businessId=${businessId}`, { headers: input.headers }))).status).toBe(400);
  });
  it("попытка обновления неподключённого бизнеса не создаёт работу", async () => {
    const response = await handlers.POST(request("POST"));
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ statistics: { state: "blocked", snapshot: null } });
    expect((await pool.query("SELECT count(*) FROM direct_statistics_cycles WHERE owner_id=$1", [owner])).rows[0].count).toBe("0");
  });
});
