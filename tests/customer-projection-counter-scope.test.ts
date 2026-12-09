import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { CustomerProjectionWorker } from "../src/server/analytics/customer-projection-worker";
import { projectionStatusFixture } from "./helpers/projection-status-fixture";

let pool: Pool; const owners: string[] = [], key = Buffer.alloc(32, 67).toString("base64");
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 6 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

it.each([
  { permission: "own", site: "https://collection.example.test", expected: true },
  { permission: "edit", site: "collection.example.test", expected: true },
  { permission: "edit", site: "other.example.test", mirror: "https://collection.example.test", expected: true },
  { permission: "own", site: "collection.example.test.evil.test", expected: false },
  { permission: "own", site: "unwanted-user@collection.example.test", expected: false },
  { permission: "own", site: "collection.example.test:8443", expected: false },
  { permission: "view", site: "collection.example.test", expected: false },
  { permission: "own", site: "collection.example.test", zone: "Asia/Yekaterinburg", expected: false },
])("проверяет тот же источник, что подключение: $permission / $site / $mirror / $zone", async ({ permission, site, mirror, zone, expected }) => {
  const f = await projectionStatusFixture(pool, owners, key), sent = await f.prepare();
  const eventName = `shturman_first_paid_${f.business.replaceAll("-", "")}`;
  let posts = 0;
  const fetcher = vi.fn<typeof fetch>(async (value, init) => {
    const url = new URL(String(value)); expect(url.origin).toBe("https://api-metrika.yandex.net");
    if (url.pathname === "/management/v1/counter/81") return Response.json({ counter: { id: 81, code: "fixture-counter-code", name: "Fixture", site,
      ...(mirror ? { site2: { site: mirror } } : {}), status: "Active", permission, time_zone_name: zone ?? "Europe/Moscow" } });
    if (url.pathname.endsWith("/goals")) return Response.json({ goals: [{ id: 103, name: "Первый оплаченный новый клиент — Штурман", type: "action", status: "Active", conditions: [{ type: "exact", url: eventName }] }] });
    if (url.pathname.endsWith("/upload")) {
      expect(init?.method).toBe("POST"); posts++;
      return Response.json({ uploading: { id: "9007199254740993", create_time: new Date().toISOString(), source_quantity: 1, line_quantity: 1, type: "BASIC", comment: url.searchParams.get("comment"), client_id_type: "CLIENT_ID", status: "PROCESSED" } });
    }
    throw Error("Unexpected payment fixture request");
  });
  expect(await new CustomerProjectionWorker(pool, { clientId: "fixture", clientSecret: "fixture", encryptionKey: key }, fetcher).run(sent.job)).toBe(expected);
  expect(posts).toBe(expected ? 1 : 0);
  expect((await pool.query("SELECT count(*) FROM customer_projection_attempts WHERE projection_id=$1", [sent.prepared.id])).rows[0].count).toBe(expected ? "1" : "0");
  if (expected) expect((await pool.query("SELECT state FROM customer_projections WHERE id=$1", [sent.prepared.id])).rows[0].state).toBe("uploaded");
});
