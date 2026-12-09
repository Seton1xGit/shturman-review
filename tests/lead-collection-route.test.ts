import { createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { LeadCollection } from "../src/server/analytics/lead-collection";
import { leadCollectionFixture } from "./helpers/lead-collection-fixture";

const owners: string[] = [], secret = "lead-collection-route-fixture-no-provider-0000000", token = randomUUID(), key = Buffer.alloc(32, 21).toString("base64"), appURL = "http://127.0.0.1:3100";
const cookie = `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`)}`;
let pool: Pool, applicationPool: Pool, owner: string, business: string, sourceId: string, publicKey: string, site: string;
let publicRoute: typeof import("../src/app/api/collect/leads/route"), ownerRoute: typeof import("../src/app/api/analytics/lead-collection/route");
beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL; if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: database, max: 3 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
  vi.stubEnv("DATABASE_URL", database); vi.stubEnv("APP_URL", appURL); vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("YANDEX_LOGIN_CLIENT_ID", "fixture-no-provider"); vi.stubEnv("YANDEX_LOGIN_CLIENT_SECRET", "fixture-no-provider");
  vi.stubEnv("YANDEX_METRIKA_CLIENT_ID", "fixture-no-provider"); vi.stubEnv("YANDEX_METRIKA_CLIENT_SECRET", "fixture-no-provider"); vi.stubEnv("TOKEN_ENCRYPTION_KEY", key);
  publicRoute = await import("../src/app/api/collect/leads/route"); ownerRoute = await import("../src/app/api/analytics/lead-collection/route");
  applicationPool = (await import("../src/server/db")).getPool();
  const f = await leadCollectionFixture(pool, owners); owner = f.owner; business = f.business; site = f.origin;
  const service = new LeadCollection(pool, key, appURL), source = await service.configure(owner, { action: "enable", operationId: randomUUID(), businessId: business, testMode: true }); sourceId = source.id;
  publicKey = (await service.installation(owner, business, sourceId)).publicKey;
  await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, owner]);
});
afterAll(async () => {
  try { await pool?.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); }
  finally { await pool?.end(); await applicationPool?.end(); delete (globalThis as typeof globalThis & { shturmanPool?: Pool }).shturmanPool; vi.unstubAllEnvs(); }
});
const payload = () => ({ externalId: randomUUID(), occurredAt: "2026-11-29T10:00:00.000Z" });
function publicRequest(data: unknown, extra: Record<string, string> = {}, query = `source=${sourceId}`) {
  return new Request(`${appURL}/api/collect/leads?${query}`, { method: "POST", headers: { origin: site, "content-type": "application/json", "x-shturman-key": publicKey, ...extra }, body: JSON.stringify(data) });
}
const ownerRequest = (data: unknown, extra: Record<string, string> = {}) => new Request(`${appURL}/api/analytics/lead-collection`, { method: "POST", headers: { cookie, origin: appURL, "content-type": "application/json", ...extra }, body: JSON.stringify(data) });
it("настоящая сессия владельца получает установку без секретов OAuth, а анонимный — отказ", async () => {
  const url = `${appURL}/api/analytics/lead-collection?businessId=${business}&testMode=true`;
  expect((await ownerRoute.GET(new Request(url))).status).toBe(401);
  const response = await ownerRoute.GET(new Request(url, { headers: { cookie } })); expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json(); expect(body.source.id).toBe(sourceId); expect(body.installation.publicKey).toBe(publicKey); expect(JSON.stringify(body)).not.toContain("fixture-no-provider");
});
it("владелец не меняет настройку с постороннего сайта и без сессии", async () => {
  const data = { action: "enable", businessId: business, operationId: randomUUID(), testMode: false };
  expect((await ownerRoute.POST(ownerRequest(data, { origin: "https://evil.example.test" }))).status).toBe(403);
  expect((await ownerRoute.POST(ownerRequest(data, { cookie: "" }))).status).toBe(401);
});
it("повтор владельческого POST создаёт один источник и не раскрывает ключ в кратком результате", async () => {
  const data = { action: "enable", businessId: business, operationId: randomUUID(), testMode: false };
  const a = await ownerRoute.POST(ownerRequest(data)), b = await ownerRoute.POST(ownerRequest(data)); expect(a.status).toBe(200); expect(b.status).toBe(200);
  const first = await a.json(); expect((await b.json()).source.id).toBe(first.source.id); expect(first.source.publicKey).toBeUndefined();
});
it("проверка CORS разрешает только точный сайт, метод и известные заголовки", async () => {
  const create = (origin: string, method = "POST", headers = "content-type,x-shturman-key") => new Request(`${appURL}/api/collect/leads?source=${sourceId}`, { method: "OPTIONS", headers: { origin, "access-control-request-method": method, "access-control-request-headers": headers } });
  const response = await publicRoute.OPTIONS(create(site)); expect(response.status).toBe(204); expect(response.headers.get("access-control-allow-origin")).toBe(site); expect(response.headers.get("access-control-allow-credentials")).toBeNull();
  expect((await publicRoute.OPTIONS(create("https://evil.example.test"))).status).toBe(403);
  expect((await publicRoute.OPTIONS(create(site, "GET"))).status).toBe(403);
  expect((await publicRoute.OPTIONS(create(site, "POST", "authorization"))).status).toBe(403);
});
it("публичный POST без сессии сохраняет заявку; повтор после потери ответа не создаёт вторую", async () => {
  const data = payload(); const first = await publicRoute.POST(publicRequest(data)); expect(first.status).toBe(202); // Deliberately discard the first body.
  const second = await publicRoute.POST(publicRequest(data)); expect(second.status).toBe(202);
  expect(await second.json()).toEqual({ accepted: true, externalId: data.externalId, testMode: true, provenance: "website_reported" });
  expect(second.headers.get("access-control-allow-origin")).toBe(site); expect(second.headers.get("vary")).toBe("Origin"); expect(second.headers.get("cache-control")).toBe("no-store");
  expect((await pool.query("SELECT count(*) FROM customer_ledger_leads WHERE owner_id=$1 AND external_id=$2", [owner, data.externalId])).rows[0].count).toBe("1");
});
it("неверный ключ, чужой Origin, лишние поля и повторённый source отвергаются", async () => {
  expect((await publicRoute.POST(publicRequest(payload(), { "x-shturman-key": "x".repeat(43) }))).status).toBe(403);
  const foreign = await publicRoute.POST(publicRequest(payload(), { origin: "https://evil.example.test" })); expect(foreign.status).toBe(403); expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
  expect((await publicRoute.POST(publicRequest({ ...payload(), status: "paid" }))).status).toBe(400);
  expect((await publicRoute.POST(publicRequest(payload(), {}, `source=${sourceId}&source=${sourceId}`))).status).toBe(400);
});
it("публичное тело ограничено размером; режим задаёт только сохранённый источник", async () => {
  expect((await publicRoute.POST(publicRequest({ ...payload(), filler: "x".repeat(4100) }))).status).toBe(413);
  expect((await publicRoute.POST(publicRequest({ ...payload(), testMode: false }))).status).toBe(400);
});
it("owner GET отвергает повтор полей и не читает чужой бизнес", async () => {
  const f = await leadCollectionFixture(pool, owners);
  expect((await ownerRoute.GET(new Request(`${appURL}/api/analytics/lead-collection?businessId=${f.business}&testMode=true`, { headers: { cookie } }))).status).toBe(404);
  expect((await ownerRoute.GET(new Request(`${appURL}/api/analytics/lead-collection?businessId=${business}&testMode=true&testMode=false`, { headers: { cookie } }))).status).toBe(400);
});
