import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { OptimizationReports } from "../src/server/optimization/reports";
import { OptimizationDecisions } from "../src/server/optimization/store";
import { OptimizationWorker } from "../src/server/optimization/worker";
import { BusinessAcquisitionSettings } from "../src/server/businesses/acquisition-settings";
import { randomUUID } from "node:crypto";
import { optimizationRuntimeFixture } from "./helpers/optimization-runtime-fixture";
import { draftConfig } from "./helpers/financial-draft-fixture";

let pool: Pool; const owners: string[] = [];
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 4 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

async function readyReports(f: Awaited<ReturnType<typeof optimizationRuntimeFixture>>) {
  const reports = new OptimizationReports(pool, draftConfig, f.fetcher);
  for (const purpose of ["total", "cohort"] as const) {
    const report = await reports.prepare(f.owner, { executionId: f.executionId, campaignId: f.campaignId, purpose });
    if (!("id" in report)) throw Error("Mature report expected");
    await reports.poll(f.owner, report.id);
    expect(await reports.read(f.owner, report.id)).toMatchObject({ state: "ready" });
  }
}

it("stops an inefficient running campaign from ten real confirmed new-customer proofs, once", async () => {
  const f = await optimizationRuntimeFixture(pool, owners); await readyReports(f);
  const service = new OptimizationDecisions(pool, draftConfig, f.fetcher), input = { executionId: f.executionId, campaignId: f.campaignId };
  let decision = await service.review(f.owner, input);
  expect(decision).toMatchObject({ kind: "pause_inefficient", state: "pending", reason: "above_target" });
  const snapshot = (await pool.query("SELECT body,provenance FROM optimization_snapshots WHERE id=$1", [decision.snapshot_id])).rows[0];
  expect(snapshot.body.customers.newPaid).toBe(10); expect(snapshot.provenance.customerReferences).toHaveLength(10);
  const worker = new OptimizationWorker(pool, draftConfig, f.fetcher);
  const settings = new BusinessAcquisitionSettings(pool);
  await settings.save(f.owner, f.businessId, { operationId: randomUUID(), expectedRevision: 1, amountRubles: "200" });
  await worker.drive(f.owner, decision.id);
  expect(f.mutations).toEqual([]);
  const unbound = (await pool.query("SELECT id,state,transmitted_at FROM campaign_control_operations WHERE optimization_decision_id=$1", [decision.id])).rows[0];
  expect(unbound).toMatchObject({ state: "prepared", transmitted_at: null });
  await f.store.cancel(f.owner, unbound.id); await service.synchronize(f.owner, decision.id);
  expect(await service.work(f.owner, decision.id)).toMatchObject({ state: "failed" });
  await settings.save(f.owner, f.businessId, { operationId: randomUUID(), expectedRevision: 2, amountRubles: "100" });
  decision = await service.review(f.owner, input);
  expect(decision).toMatchObject({ kind: "pause_inefficient", state: "pending" });
  await worker.drive(f.owner, decision.id);
  expect(await service.work(f.owner, decision.id)).toMatchObject({ state: "applied" });
  expect(f.mutations.map(m => [m.service, m.method])).toEqual([["campaigns", "suspend"]]);
  expect(f.provider.campaigns[0]!.State).toBe("SUSPENDED");
  await worker.drive(f.owner, decision.id); expect(f.mutations).toHaveLength(1);
  expect((await pool.query("SELECT phase FROM optimization_control_checks WHERE decision_id=$1 ORDER BY phase", [decision.id])).rows.map(r => r.phase)).toEqual(["dispatch", "transmit"]);
}, 900000);

it("grows an efficient campaign inside the original reservation and refuses a second economic effect", async () => {
  const f = await optimizationRuntimeFixture(pool, owners); f.reports.costMicros = 200000000n; await readyReports(f);
  const before = (await pool.query("SELECT limit_kopecks,reserved_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0];
  const service = new OptimizationDecisions(pool, draftConfig, f.fetcher), input = { executionId: f.executionId, campaignId: f.campaignId };
  const decision = await service.review(f.owner, input);
  expect(decision).toMatchObject({ kind: "increase", state: "pending", reason: "below_target" });
  const worker = new OptimizationWorker(pool, draftConfig, f.fetcher), secondWorker = new OptimizationWorker(pool, draftConfig, f.fetcher);
  f.control.lose = true; // Apply once and lose the reply. Both workers must reconcile rather than resend.
  await Promise.all([worker.drive(f.owner, decision.id), secondWorker.drive(f.owner, decision.id)]);
  expect(f.mutations).toHaveLength(1);
  const effect = (await pool.query("SELECT id,transmitted_at FROM campaign_control_operations WHERE optimization_decision_id=$1", [decision.id])).rows[0];
  expect(effect.transmitted_at).toBeInstanceOf(Date);
  // Lost replies require the next ordinary controller observation, not an invented immediate confirmation.
  await f.worker.run(f.owner, effect.id);
  await service.synchronize(f.owner, decision.id);
  expect(await service.work(f.owner, decision.id)).toMatchObject({ state: "applied" });
  expect(f.mutations.map(m => [m.service, m.method])).toEqual([["campaigns", "update"]]);
  expect((await pool.query("SELECT limit_kopecks,reserved_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0]).toEqual(before);
  await worker.drive(f.owner, decision.id); expect(f.mutations).toHaveLength(1);
  const refreshing = await service.review(f.owner, input);
  expect(refreshing).toMatchObject({ kind: "wait", reason: "expenses_incomplete", state: "observed" });
  expect(f.mutations).toHaveLength(1);
  await readyReports(f);
  const next = await service.review(f.owner, input);
  expect(next).toMatchObject({ kind: "wait", reason: "period_cooldown", state: "observed" });
  expect(f.mutations).toHaveLength(1);
}, 900000);
