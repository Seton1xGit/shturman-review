import { createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { CustomerLedger } from "../src/server/analytics/customer-ledger";
import { leadCollectionFixture } from "./helpers/lead-collection-fixture";

const appURL = "http://127.0.0.1:3100", secret = "customer-history-route-no-real-provider-0000000", owners: string[] = [], token = randomUUID();
const key = Buffer.alloc(32, 27).toString("base64"), paidAt = "2026-11-29T11:00:00.123Z";
let pool: Pool, applicationPool: Pool, handlers: typeof import("../src/app/api/analytics/customer-history/route"), owner: string, businessId: string, personId: string, leadId: string;
const cookie = `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`)}`;
beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: database, max: 3 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
  vi.stubEnv("DATABASE_URL", database); vi.stubEnv("APP_URL", appURL); vi.stubEnv("AUTH_SECRET", secret); vi.stubEnv("TOKEN_ENCRYPTION_KEY", key);
  vi.stubEnv("YANDEX_LOGIN_CLIENT_ID", "fixture-no-provider"); vi.stubEnv("YANDEX_LOGIN_CLIENT_SECRET", "fixture-no-provider");
  handlers = await import("../src/app/api/analytics/customer-history/route"); applicationPool = (await import("../src/server/db")).getPool();
  const f = await leadCollectionFixture(pool, owners); owner = f.owner; businessId = f.business;
  const ledger = new CustomerLedger(pool, key), lead = await ledger.receive(owner, businessId, { operationId: randomUUID(), externalId: randomUUID(), occurredAt: "2026-11-29T10:00:00.000Z", testMode: false });
  const paid = await ledger.change(owner, businessId, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt, customer: { reference: "history-route-person" } });
  personId = paid.customerId!; leadId = lead.id;
  await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, owner]);
}, 120000);
afterAll(async () => {
  try { await pool?.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); }
  finally { await pool?.end(); await applicationPool?.end(); delete (globalThis as typeof globalThis & { shturmanPool?: Pool }).shturmanPool; vi.unstubAllEnvs(); }
});
function request(method: "GET" | "POST", data?: Record<string, unknown>, authenticated = true, origin = appURL) {
  const headers: Record<string, string> = { Origin: origin, "Content-Type": "application/json" }; if (authenticated) headers.Cookie = cookie;
  return new Request(`${appURL}/api/analytics/customer-history${method === "GET" ? `?${new URLSearchParams(Object.entries(data ?? { businessId, personId, testMode: false }).map(([key, value]) => [key, String(value)]))}` : ""}`,
    { method, headers, ...(method === "POST" ? { body: JSON.stringify(data ?? { businessId, command: { operationId: randomUUID(), personId, testMode: false, action: "set_history", classification: "new", expectedRevision: 0, expectedFirstPayment: { leadId, paidAt } } }) } : {}) });
}
it.each(["GET", "POST"] as const)("проверяет настоящую сессию: %s", async method => { expect((await handlers[method](request(method, undefined, false))).status).toBe(401); });
it("отвергает поддельную подпись и другой сайт", async () => {
  const forged = request("GET"); forged.headers.set("Cookie", "better-auth.session_token=forged.signature");
  expect((await handlers.GET(forged)).status).toBe(401); expect((await handlers.POST(request("POST", undefined, true, "https://foreign.example"))).status).toBe(403);
});
it("чтение ничего не подтверждает, не выдаёт секреты и не кешируется", async () => {
  const response = await handlers.GET(request("GET")); expect(response.status).toBe(200); expect(response.headers.get("Cache-Control")).toBe("no-store");
  const value = await response.json(); expect(value).toMatchObject({ businessId, person: { revision: 0, effectiveClassification: "unknown" }, changes: [] });
  expect(JSON.stringify(value)).not.toMatch(/envelope|request_hash|tokens|owner_id/);
  expect((await pool.query("SELECT count(*) FROM customer_history_commands WHERE owner_id=$1", [owner])).rows[0].count).toBe("0");
});
it("проверяет чужого клиента и другой режим", async () => {
  const other = await leadCollectionFixture(pool, owners), ledger = new CustomerLedger(pool, key), lead = await ledger.receive(other.owner, other.business, { operationId: randomUUID(), externalId: randomUUID(), occurredAt: "2026-11-29T10:00:00.000Z", testMode: false });
  const paid = await ledger.change(other.owner, other.business, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt, customer: { reference: "other-person" } });
  expect((await handlers.GET(request("GET", { businessId, personId: paid.customerId, testMode: false }))).status).toBe(404);
  expect((await handlers.GET(request("GET", { businessId, personId, testMode: true }))).status).toBe(404);
  expect((await handlers.POST(request("POST", { businessId, command: { operationId: randomUUID(), personId: paid.customerId, testMode: false, action: "set_history", classification: "new", expectedRevision: 0, expectedFirstPayment: { leadId: lead.id, paidAt } } }))).status).toBe(404);
});
it("отвергает лишние и повторные параметры, ложное true, владельца из формы", async () => {
  const input = request("GET"); expect((await handlers.GET(new Request(input.url + "&testMode=true", { headers: input.headers }))).status).toBe(400);
  for (const extra of [{ testMode: "yes" }, { limit: "1e1" }, { owner: "other" }]) expect((await handlers.GET(request("GET", { businessId, personId, testMode: false, ...extra }))).status).toBe(400);
  const post = request("POST"), data = await post.json();
  expect((await handlers.POST(request("POST", { ...data, owner: "other" }))).status).toBe(400);
  expect((await handlers.POST(new Request(post.url + "?testMode=false", { method: "POST", headers: post.headers, body: JSON.stringify(data) }))).status).toBe(400);
});
it("пишет в настоящую базу, повторяет результат и отдаёт последовательные страницы", async () => {
  const original = request("POST"), data = await original.clone().json(), response = await handlers.POST(original);
  expect(response.status).toBe(200); expect(response.headers.get("Cache-Control")).toBe("no-store"); const saved = await response.json();
  expect(saved).toMatchObject({ person: { revision: 1, applicability: "confirmed", effectiveClassification: "new" } });
  expect(await (await handlers.POST(request("POST", data))).json()).toEqual(saved);
  expect((await pool.query("SELECT count(*) FROM customer_history_commands WHERE owner_id=$1", [owner])).rows[0].count).toBe("1");
  expect((await handlers.POST(request("POST", { ...data, command: { ...data.command, operationId: randomUUID(), expectedRevision: 1, classification: "existing" } }))).status).toBe(200);
  const first = await (await handlers.GET(request("GET", { businessId, personId, testMode: false, limit: 1 }))).json();
  const second = await (await handlers.GET(request("GET", { businessId, personId, testMode: false, limit: 1, cursor: first.nextCursor }))).json();
  expect(first.changes.map((x: { revision: number }) => x.revision)).toEqual([2]); expect(second.changes.map((x: { revision: number }) => x.revision)).toEqual([1]); expect(second.nextCursor).toBeNull();
});
