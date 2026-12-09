import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { attributionEvidenceFixture } from "./helpers/attribution-evidence-fixture";
import { CustomerAttributionEvidenceWorker } from "../src/server/analytics/customer-attribution-evidence-worker";
import { runWorker } from "../src/server/jobs/worker-loop";

let pool: Pool; const owners: string[] = [], key = Buffer.alloc(32, 65).toString("base64");
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 6 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });

it("не показывает остановленную проверку актуальной и различает исчерпанные попытки", async () => {
  const f = await attributionEvidenceFixture(pool, owners, key);
  await pool.query("UPDATE jobs SET state='failed',lease_token=NULL,lease_until=NULL,finished_at=clock_timestamp() WHERE id=$1", [f.scan.jobId]);
  expect(await f.evidence.read(f.owner, f.business, f.scan.id)).toMatchObject({ state: "attention", phase: "hits" });
  await f.claim();
  await pool.query("UPDATE customer_attribution_scans SET phase='stale' WHERE id=$1", [f.scan.id]);
  expect(await f.evidence.read(f.owner, f.business, f.scan.id)).toMatchObject({ state: "stale", current: false });
}, 600000);
afterAll(async () => { await pool?.end(); });

it("пределы размера совпадают с ядром: 512 дней и миллион строк включительно", async () => {
  for (const [days, rows, expected] of [[512, 1000000, true], [513, 1000000, false], [512, 1000001, false], [0, 0, false], [1, 0, true]] as const) {
    expect((await pool.query("SELECT customer_attribution_scan_size_allowed($1,$2) allowed", [days, rows])).rows[0].allowed).toBe(expected);
  }
});

it("сохраняет собственную связь после обоих проходов, повтор не дублирует факт, смена кабинета снимает актуальность", async () => {
  const f = await attributionEvidenceFixture(pool, owners, key);
  const duplicate = await f.evidence.prepare(f.owner, f.business, f.evidencePlan.id); expect(duplicate).toEqual(f.scan);
  const initial = await f.claim();
  await expect(pool.query("UPDATE customer_attribution_scans SET phase='complete',result=$2 WHERE id=$1", [f.scan.id, JSON.stringify({ kind: "candidate", campaignId: "777", scopeHash: "b".repeat(64), sourceHash: "a".repeat(64) })])).rejects.toMatchObject({ code: "23514" });
  expect(await f.evidence.step(initial)).toBe(false);
  await expect(f.evidence.step(initial)).rejects.toMatchObject({ status: 409 });
  for (let turn = 0; turn < 8 && (await f.evidence.read(f.owner, f.business, f.scan.id)).state === "checking"; turn++) await f.evidence.step(await f.claim());
  const confirmed = await f.evidence.read(f.owner, f.business, f.scan.id);
  expect(confirmed).toMatchObject({ state: "confirmed", current: true, phase: "complete", historicalResult: { kind: "candidate", campaignId: "777" } });
  expect((await pool.query("SELECT count(*) FROM customer_attribution_scan_parts WHERE scan_id=$1", [f.scan.id])).rows[0].count).toBe("2");
  expect(JSON.stringify(confirmed.historicalResult)).not.toContain("9007199254740993");
  await expect(pool.query("DELETE FROM customer_attribution_scans WHERE id=$1", [f.scan.id])).rejects.toMatchObject({ code: "23514" });
  await expect(pool.query("UPDATE customer_attribution_scan_parts SET matching_indices='[]' WHERE scan_id=$1", [f.scan.id])).rejects.toMatchObject({ code: "23514" });
  await expect(f.evidence.read(randomUUID(), f.business, f.scan.id)).rejects.toMatchObject({ status: 404 });
  await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]);
  expect(await f.evidence.read(f.owner, f.business, f.scan.id)).toMatchObject({ state: "stale", current: false, historicalResult: confirmed.historicalResult });
}, 600000);

it("за запуск читает максимум две части и не публикует неоднозначную загрузку", async () => {
  const f = await attributionEvidenceFixture(pool, owners, key, 3), worker = new CustomerAttributionEvidenceWorker(pool, key);
  const stopped = new AbortController(); stopped.abort();
  expect(await new CustomerAttributionEvidenceWorker(pool, key, stopped.signal).run(await f.claim())).toBe(false);
  expect((await pool.query("SELECT count(*) FROM customer_attribution_scan_parts WHERE scan_id=$1", [f.scan.id])).rows[0].count).toBe("0");
  expect(await worker.run(await f.claim())).toBe(false);
  expect((await pool.query("SELECT count(*) FROM customer_attribution_scan_parts WHERE scan_id=$1", [f.scan.id])).rows[0].count).toBe("2");
  const shared = await f.claim();
  expect(await Promise.all([worker.run(shared), worker.run(shared)])).toEqual([false, false]);
  expect((await pool.query("SELECT count(*) FROM customer_attribution_scan_parts WHERE scan_id=$1", [f.scan.id])).rows[0].count).toBe("3");
  for (let turn = 0; turn < 8 && (await f.evidence.read(f.owner, f.business, f.scan.id)).state === "checking"; turn++) await worker.run(await f.claim());
  expect(await f.evidence.read(f.owner, f.business, f.scan.id)).toMatchObject({ state: "needs_data", historicalResult: { kind: "needs_data", reason: "ambiguous_hit" } });
}, 600000);

it("обычный фоновый процесс выполняет отдельную ветку без HTTP", async () => {
  const f = await attributionEvidenceFixture(pool, owners, key, 1, true), controller = new AbortController();
  const fetcher = vi.fn<typeof fetch>(async () => { throw Error("Evidence must not use HTTP"); });
  const timer = setTimeout(() => controller.abort(), 45000);
  try { await runWorker(pool, null, fetcher, { signal: controller.signal, metrikaConfig: { clientId: "fixture", clientSecret: "fixture", encryptionKey: key }, heartbeat: async () => undefined, log: text => { if (text.startsWith("Проверка рекламной связи завершена")) controller.abort(); } }); }
  finally { clearTimeout(timer); }
  expect(await f.evidence.read(f.owner, f.business, f.scan.id)).toMatchObject({ state: "confirmed" });
  expect(fetcher).not.toHaveBeenCalled();
}, 600000);
