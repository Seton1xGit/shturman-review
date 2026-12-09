import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { encryptToken } from "../src/server/auth/token-crypto";
import { MetrikaLogSnapshots } from "../src/server/analytics/metrika-log-snapshots";
import { MetrikaLogSnapshotWorker } from "../src/server/analytics/metrika-log-snapshot-worker";
import { metrikaLogPlan } from "../src/server/integrations/metrika-logs";
import type { Job } from "../src/server/jobs/store";
import { leadCollectionFixture } from "./helpers/lead-collection-fixture";

const key = Buffer.alloc(32, 30).toString("base64"), owners: string[] = [];
let pool: Pool;
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
});
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

async function fixture() {
  const f = await leadCollectionFixture(pool, owners), service = new MetrikaLogSnapshots(pool, key), id = randomUUID();
  await pool.query("UPDATE metrika_connections SET tokens_envelope=$2 WHERE business_id=$1", [f.business, encryptToken(JSON.stringify({ accessToken: "fixture-processing-wait" }), `${f.owner}:metrika:${f.business}:tokens:${f.connection}`, key)]);
  const day = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  const prepared = await service.prepare(f.owner, f.business, { id, day, source: "hits" });
  const claim = async () => {
    const row = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 AND state='pending' RETURNING id,owner_id,kind,payload,lease_token,attempts", [prepared.jobId, randomUUID()])).rows[0];
    expect(row).toBeDefined(); return row!;
  };
  return { ...f, service, id, day, jobId: prepared.jobId, claim };
}

it("более пяти успешных чтений подготовки не исчерпывают попытки и заканчиваются одним снимком", async () => {
  const f = await fixture(), fields = metrikaLogPlan({ day: f.day, source: "hits", timeZone: "Europe/Moscow" }, new Date()).fields;
  let ready = false, cleaned = false;
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
  const record = (status: string) => ({ log_request: { request_id: "9007199254740993", counter_id: 81, source: "hits", date1: f.day, date2: f.day, fields, attribution: "AUTOMATIC", status, size: 0, parts: [] } });
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/management/v1/counter/81") return json({ counter: { id: 81, name: "Fixture", code: "fixture-counter-code", site: new URL(f.origin).hostname, status: "Active", permission: "own", time_zone_name: "Europe/Moscow" } });
    if (path.endsWith("/logrequests/evaluate")) return json({ log_request_evaluation: { possible: true, max_possible_day_quantity: 21 } });
    if (path.endsWith("/logrequests") && init?.method === "POST") return json(record("created"));
    if (path.endsWith("/clean") && init?.method === "POST") { cleaned = true; return json(record("cleaned_by_user")); }
    if (path.endsWith("/logrequest/9007199254740993")) return json(record(cleaned ? "cleaned_by_user" : ready ? "processed" : "created"));
    throw Error("Unexpected wait test request");
  });
  const worker = new MetrikaLogSnapshotWorker(pool, { clientId: "fixture", clientSecret: "fixture", encryptionKey: key }, fetcher);
  for (let attempt = 0; attempt < 7; attempt++) {
    expect(await worker.run(await f.claim())).toBe(false);
    const row = (await pool.query("SELECT state,attempts,extract(epoch FROM run_after-clock_timestamp())::float8 AS delay FROM jobs WHERE id=$1", [f.jobId])).rows[0];
    expect(row.state).toBe("pending"); expect(row.attempts).toBe(0); expect(row.delay).toBeGreaterThan(25); expect(row.delay).toBeLessThanOrEqual(31);
  }
  ready = true; expect(await worker.run(await f.claim())).toBe(true);
  expect(await f.service.read(f.owner, f.business, f.id)).toMatchObject({ state: "complete", cleanupState: "cleaned" });
  expect(fetcher.mock.calls.filter(([input, init]) => init?.method === "POST" && new URL(String(input)).pathname.endsWith("/logrequests"))).toHaveLength(1);
  expect(fetcher.mock.calls.filter(([input, init]) => init?.method === "POST" && new URL(String(input)).pathname.endsWith("/clean"))).toHaveLength(1);
});

it("ошибка сети продолжает расходовать попытки и прекращает повторы на пределе", async () => {
  const f = await fixture(), fetcher = vi.fn<typeof fetch>(async () => { throw TypeError("Fixture network failure"); });
  const worker = new MetrikaLogSnapshotWorker(pool, { clientId: "fixture", clientSecret: "fixture", encryptionKey: key }, fetcher);
  expect(await worker.run(await f.claim())).toBe(false);
  expect((await pool.query("SELECT state,attempts FROM jobs WHERE id=$1", [f.jobId])).rows[0]).toMatchObject({ state: "pending", attempts: 1 });
  await pool.query("UPDATE jobs SET attempts=max_attempts-1 WHERE id=$1", [f.jobId]);
  expect(await worker.run(await f.claim())).toBe(false);
  const row = (await pool.query("SELECT state,attempts,max_attempts FROM jobs WHERE id=$1", [f.jobId])).rows[0];
  expect(row.state).toBe("failed"); expect(row.attempts).toBe(row.max_attempts); expect(fetcher).toHaveBeenCalledTimes(2);
  expect((await pool.query("SELECT count(*) FROM metrika_log_export_attempts WHERE export_id=$1", [f.id])).rows[0].count).toBe("0");
});
