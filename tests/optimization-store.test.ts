import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { OptimizationDecisions } from "../src/server/optimization/store";
import { OptimizationWorker } from "../src/server/optimization/worker";
import { campaignControlFixture } from "./helpers/campaign-control-fixture";
import { draftConfig } from "./helpers/financial-draft-fixture";

let pool: Pool; const owners: string[] = [];
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 4 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

it("keeps one immutable waiting decision without inventing zero customers or sending writes", async () => {
  const f = await campaignControlFixture(pool, owners), service = new OptimizationDecisions(pool, draftConfig, f.fetcher);
  const input = { executionId: f.executionId, campaignId: f.campaignId };
  const first = await service.review(f.owner, input), repeat = await service.review(f.owner, input);
  expect(repeat.id).toBe(first.id); expect(first).toMatchObject({ kind: "wait", state: "observed", reason: "cohort_window_not_ready" });
  expect(first.proposal).toMatchObject({ canSpend: false, dispatchAllowed: false });
  expect((await service.latest(f.owner, f.businessId))[0]?.explanation).toContain("окна первых оплат");
  expect((await pool.query("SELECT count(*)::int n FROM optimization_snapshots WHERE owner_id=$1", [f.owner])).rows[0].n).toBe(1);
  expect((await pool.query("SELECT count(*)::int n FROM campaign_control_operations WHERE owner_id=$1", [f.owner])).rows[0].n).toBe(0);
  await expect(pool.query("UPDATE optimization_snapshots SET source_hash=repeat('f',64) WHERE id=$1", [first.snapshot_id])).rejects.toMatchObject({ code: "23514" });
  await expect(pool.query("UPDATE optimization_decisions SET explanation='Changed' WHERE id=$1", [first.id])).rejects.toMatchObject({ code: "23514" });
  await expect(pool.query("UPDATE optimization_decisions SET state='applied' WHERE id=$1", [first.id])).rejects.toMatchObject({ code: "23514" });
  expect(f.mutations).toEqual([]);
});

it("hides other owners' decisions and refuses an unknown owned campaign", async () => {
  const f = await campaignControlFixture(pool, owners), service = new OptimizationDecisions(pool, draftConfig, f.fetcher);
  const value = await service.review(f.owner, { executionId: f.executionId, campaignId: f.campaignId });
  await expect(service.work(`foreign-${randomUUID()}`, value.id)).rejects.toMatchObject({ status: 404 });
  await expect(service.review(f.owner, { executionId: f.executionId, campaignId: f.campaignId + 999 })).rejects.toBeDefined();
  expect(f.mutations).toEqual([]);
});

it("the ordinary optimization worker revisits an active budget and still waits on an open cohort", async () => {
  const f = await campaignControlFixture(pool, owners);
  await pool.query("UPDATE budget_plans SET status='active' WHERE id=$1", [f.planId]);
  const worker = new OptimizationWorker(pool, draftConfig, f.fetcher);
  expect(await worker.tick()).toBe(true);
  expect(await worker.tick()).toBe(true); // The pending read-only total report is polled next.
  expect(await worker.tick()).toBe(false);
  const service = new OptimizationDecisions(pool, draftConfig, f.fetcher);
  expect((await service.latest(f.owner, f.businessId))[0]).toMatchObject({ kind: "wait", state: "observed", reason: "cohort_window_not_ready" });
  expect(f.mutations).toEqual([]);
});
