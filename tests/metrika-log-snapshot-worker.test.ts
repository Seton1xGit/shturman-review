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
import { runWorker } from "../src/server/jobs/worker-loop";

let pool: Pool; const owners: string[] = [], key = Buffer.alloc(32, 44).toString("base64"), day = "2026-11-29";
const config = { clientId: "fixture", clientSecret: "fixture", encryptionKey: key };
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL; if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });
async function fixture() {
  const f = await leadCollectionFixture(pool, owners), service = new MetrikaLogSnapshots(pool, key), id = randomUUID();
  await pool.query("UPDATE metrika_connections SET tokens_envelope=$2 WHERE business_id=$1", [f.business, encryptToken(JSON.stringify({ accessToken: "fixture-log-worker-token" }), `${f.owner}:metrika:${f.business}:tokens:${f.connection}`, key)]);
  const prepared = await service.prepare(f.owner, f.business, { id, day, source: "hits" });
  const claim = async () => (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [prepared.jobId, randomUUID()])).rows[0]!;
  return { ...f, service, id, claim, job: await claim() };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const json = (body: unknown, status = 200, headers: HeadersInit = {}) => new Response(JSON.stringify(body), { status, headers });
function provider(f: Fixture, options: { loseCreate?: boolean; loseClean?: boolean; quota?: boolean; onEvaluate?: () => Promise<void>; onCreate?: () => Promise<void> } = {}) {
  const fields = metrikaLogPlan({ day, source: "hits", timeZone: "Europe/Moscow" }, new Date()).fields;
  const text = fields.join("\t") + "\n" + [81, "9007199254740993", "9007199254740995", "9007199254740997", day + " 10:00:00", 0, "[103]"].join("\t") + "\n";
  const calls = { creates: 0, cleans: 0, downloads: 0, cleaned: false };
  const record = (status = "processed") => ({ log_request: { request_id: "9007199254740993", counter_id: 81, source: "hits", date1: day, date2: day, fields, attribution: "AUTOMATIC", status,
    size: status === "processed" ? Buffer.byteLength(text) : 0, parts: status === "processed" ? [{ part_number: 0, size: Buffer.byteLength(text) }] : [] } });
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input)); expect(url.origin).toBe("https://api-metrika.yandex.net"); expect(init?.signal).toBeInstanceOf(AbortSignal);
    if (url.pathname === "/management/v1/counter/81") return json({ counter: { id: 81, name: "Fixture", code: "fixture-counter-code", site: new URL(f.origin).hostname, status: "Active", permission: "own", time_zone_name: "Europe/Moscow" } });
    if (url.pathname.endsWith("/logrequests/evaluate")) {
      await options.onEvaluate?.(); if (options.quota) return json({ errors: [] }, 429, { "Retry-After": "90" });
      return json({ log_request_evaluation: { possible: true, max_possible_day_quantity: 21 } });
    }
    if (url.pathname.endsWith("/logrequests")) { expect(init?.method).toBe("POST"); calls.creates++; await options.onCreate?.(); if (options.loseCreate) throw TypeError("Lost fixture creation response"); return json(record("created")); }
    if (url.pathname.endsWith("/download")) { calls.downloads++; return new Response(text); }
    if (url.pathname.endsWith("/clean")) { expect(init?.method).toBe("POST"); calls.cleans++; calls.cleaned = true; if (options.loseClean) throw TypeError("Lost fixture cleanup response"); return json(record("cleaned_by_user")); }
    if (url.pathname.endsWith("/logrequest/9007199254740993")) return json(record(calls.cleaned ? "cleaned_by_user" : "processed"));
    throw Error("Unexpected fixture request");
  });
  return { fetcher, calls };
}

it("обычная очередь без Директа выполняет собственную ветку выгрузки", async () => {
  const f = await fixture(), api = provider(f), controller = new AbortController();
  await pool.query("UPDATE jobs SET state='pending',lease_token=NULL,lease_until=NULL,run_after=clock_timestamp() WHERE id=$1", [f.job.id]);
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    await runWorker(pool, null, api.fetcher, { metrikaConfig: config, signal: controller.signal, heartbeat: async () => undefined, log: message => { if (message.startsWith("Проверка выгрузки Метрики завершена")) controller.abort(); } });
  } finally { clearTimeout(timer); }
  expect((await pool.query("SELECT state FROM jobs WHERE id=$1", [f.job.id])).rows[0].state).toBe("succeeded");
  expect(await f.service.current(f.owner, f.business, { day, source: "hits" })).toMatchObject({ state: "complete", rowCount: 1, cleanupState: "cleaned" });
  expect(api.calls.creates).toBe(1); expect(api.calls.cleans).toBe(1);
});
it("создаёт собственную выгрузку один раз, сохраняет все данные и чистит только после публикации", async () => {
  const f = await fixture(), api = provider(f);
  expect(await new MetrikaLogSnapshotWorker(pool, config, api.fetcher).run(f.job)).toBe(true);
  expect(api.calls).toEqual({ creates: 1, cleans: 1, downloads: 1, cleaned: true });
  expect(await f.service.current(f.owner, f.business, { day, source: "hits" })).toMatchObject({ id: f.id, state: "complete", rowCount: 1, cleanupState: "cleaned" });
  expect((await f.service.readPart(f.owner, f.business, f.id, 0)).rows[0]).toMatchObject({ watchId: "9007199254740993" });
});
it("после неизвестного создания новое право не создаёт вторую выгрузку", async () => {
  const f = await fixture(), api = provider(f, { loseCreate: true }), worker = new MetrikaLogSnapshotWorker(pool, config, api.fetcher);
  expect(await worker.run(f.job)).toBe(false); const before = api.fetcher.mock.calls.length;
  expect(await worker.run(await f.claim())).toBe(true); expect(api.fetcher).toHaveBeenCalledTimes(before);
  expect(api.calls.creates).toBe(1); expect(api.calls.cleans).toBe(0); expect(await f.service.read(f.owner, f.business, f.id)).toMatchObject({ state: "unknown", requestId: null });
});
it("ограничение оценки не расходует допуск создания и сохраняет задержку", async () => {
  const f = await fixture(), api = provider(f, { quota: true }), before = Date.now();
  expect(await new MetrikaLogSnapshotWorker(pool, config, api.fetcher).run(f.job)).toBe(false);
  expect(api.calls.creates).toBe(0); expect((await pool.query("SELECT count(*) FROM metrika_log_export_attempts WHERE export_id=$1", [f.id])).rows[0].count).toBe("0");
  const job = (await pool.query<{ run_after: Date }>("SELECT run_after FROM jobs WHERE id=$1", [f.job.id])).rows[0]!;
  expect(job.run_after.getTime()).toBeGreaterThanOrEqual(before + 89000);
});
it("потерянный ответ очистки сверяет тот же номер без повторного удаления", async () => {
  const f = await fixture(), api = provider(f, { loseClean: true }), worker = new MetrikaLogSnapshotWorker(pool, config, api.fetcher);
  expect(await worker.run(f.job)).toBe(false); expect(api.calls.cleans).toBe(1);
  expect(await worker.run(await f.claim())).toBe(true); expect(api.calls.cleans).toBe(1); expect(api.calls.creates).toBe(1);
  expect(await f.service.read(f.owner, f.business, f.id)).toMatchObject({ state: "complete", cleanupState: "cleaned" });
});
it("смена подключения во время оценки запрещает следующий POST", async () => {
  const f = await fixture(), api = provider(f, { onEvaluate: async () => { await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1", [f.business]); } });
  expect(await new MetrikaLogSnapshotWorker(pool, config, api.fetcher).run(f.job)).toBe(false); expect(api.calls.creates).toBe(0);
  expect((await pool.query("SELECT status FROM metrika_connections WHERE business_id=$1", [f.business])).rows[0].status).toBe("disconnected");
  expect(api.fetcher.mock.calls.some(([input]) => new URL(String(input)).pathname.endsWith("/logrequests/evaluate"))).toBe(true);
  expect((await pool.query("SELECT count(*) FROM metrika_log_export_attempts WHERE export_id=$1", [f.id])).rows[0].count).toBe("0");
});
it("поздний ответ утратившего право исполнителя сохраняет номер без публикации", async () => {
  const f = await fixture(), api = provider(f, { onCreate: async () => { await pool.query("UPDATE jobs SET lease_token=$2 WHERE id=$1", [f.job.id, randomUUID()]); } });
  expect(await new MetrikaLogSnapshotWorker(pool, config, api.fetcher).run(f.job)).toBe(false);
  expect(api.calls.creates).toBe(1); expect(api.calls.downloads).toBe(0); expect(api.calls.cleans).toBe(0);
  expect(await f.service.read(f.owner, f.business, f.id)).toMatchObject({ requestId: "9007199254740993", state: "processing" });
  expect(await f.service.current(f.owner, f.business, { day, source: "hits" })).toBeNull();
});
