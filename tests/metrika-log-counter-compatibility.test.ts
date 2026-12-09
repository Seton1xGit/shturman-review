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

const key = Buffer.alloc(32, 29).toString("base64"), owners: string[] = [];
let pool: Pool;
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
});
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

it.each([
  { permission: "own", address: "host", allowed: true },
  { permission: "edit", address: "host", allowed: true },
  { permission: "own", address: "url", allowed: true },
  { permission: "edit", address: "url", allowed: true },
  { permission: "view", address: "host", allowed: false },
  { permission: "own", address: "foreign", allowed: false },
  { permission: "own", address: "userinfo", allowed: false },
  { permission: "own", address: "port", allowed: false },
  { permission: "own", address: "host", timeZone: "UTC", allowed: false },
  { permission: "own", address: "host", status: "Deleted", allowed: false },
])("счётчик $permission / $address / $timeZone / $status: разрешение $allowed", async sample => {
  const f = await leadCollectionFixture(pool, owners), service = new MetrikaLogSnapshots(pool, key), id = randomUUID();
  await pool.query("UPDATE metrika_connections SET tokens_envelope=$2 WHERE business_id=$1", [f.business, encryptToken(JSON.stringify({ accessToken: "fixture-counter-compatibility" }), `${f.owner}:metrika:${f.business}:tokens:${f.connection}`, key)]);
  const day = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  const prepared = await service.prepare(f.owner, f.business, { id, day, source: "hits" });
  const job = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [prepared.jobId, randomUUID()])).rows[0]!;
  const hostname = new URL(f.origin).hostname;
  const sites: Record<string, string> = { host: hostname, url: `https://${hostname}/`, foreign: "foreign.example", userinfo: `https://user@${hostname}`, port: `${hostname}:444` };
  const fields = metrikaLogPlan({ day, source: "hits", timeZone: "Europe/Moscow" }, new Date()).fields;
  let cleaned = false;
  const reply = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
  const record = (status: string) => ({ log_request: { request_id: "9007199254740993", counter_id: 81, source: "hits", date1: day, date2: day, fields, attribution: "AUTOMATIC", status, size: 0, parts: [] } });
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input)); expect(url.origin).toBe("https://api-metrika.yandex.net");
    if (url.pathname === "/management/v1/counter/81") return reply({ counter: { id: 81, name: "Fixture", code: "fixture-counter-code", site: sites[sample.address], status: sample.status ?? "Active", permission: sample.permission, time_zone_name: sample.timeZone ?? "Europe/Moscow" } });
    if (url.pathname.endsWith("/logrequests/evaluate")) return reply({ log_request_evaluation: { possible: true, max_possible_day_quantity: 21 } });
    if (url.pathname.endsWith("/logrequests") && init?.method === "POST") return reply(record("created"));
    if (url.pathname.endsWith("/clean") && init?.method === "POST") { cleaned = true; return reply(record("cleaned_by_user")); }
    if (url.pathname.endsWith("/logrequest/9007199254740993")) return reply(record(cleaned ? "cleaned_by_user" : "processed"));
    throw Error("Unexpected counter compatibility request");
  });
  const worker = new MetrikaLogSnapshotWorker(pool, { clientId: "fixture", clientSecret: "fixture", encryptionKey: key }, fetcher);
  expect(await worker.run(job)).toBe(sample.allowed);
  const posts = fetcher.mock.calls.filter(([, init]) => init?.method === "POST").map(([input]) => new URL(String(input)).pathname);
  expect(posts).toEqual(sample.allowed ? ["/management/v1/counter/81/logrequests", "/management/v1/counter/81/logrequest/9007199254740993/clean"] : []);
  if (sample.allowed) expect(await service.read(f.owner, f.business, id)).toMatchObject({ state: "complete", cleanupState: "cleaned" });
  else expect((await pool.query("SELECT count(*) FROM metrika_log_export_attempts WHERE export_id=$1", [id])).rows[0].count).toBe("0");
});
