import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { campaignControlFixture } from "./helpers/campaign-control-fixture";
import { draftConfig } from "./helpers/financial-draft-fixture";
import { DirectStatisticsCycles } from "../src/server/statistics/direct-cycles";
import { BudgetHaltRecords } from "../src/server/campaigns/budget-halts";
import { BudgetHaltSchedule } from "../src/server/campaigns/budget-halt-schedule";
import { BudgetHaltWorker } from "../src/server/campaigns/budget-halt-worker";
import type { Job } from "../src/server/jobs/store";

let pool: Pool; const owners: string[] = [];
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Own test database required");
  pool = new Pool({ connectionString: url, max: 4 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

it("protectively stops a genuinely prepared financial campaign without analytics or new-spending permission", async () => {
  const f = await campaignControlFixture(pool, owners);
  const launch = await f.worker.prepare(f.owner, { operationId: randomUUID(), executionId: f.executionId, campaignId: f.campaignId, kind: "launch", explanation: "Технический запуск для проверки защиты." });
  expect((await f.worker.run(f.owner, launch.id)).state).toBe("verified"); f.mutations.splice(0);
  vi.useRealTimers(); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]);
  await pool.query("UPDATE businesses SET offer='Описание изменено после запуска' WHERE id=$1", [f.businessId]);
  const cycles = new DirectStatisticsCycles(pool), id = await cycles.prepare(f.owner, { businessId: f.businessId, startsOn: f.startsOn, endsOn: f.startsOn });
  const claim = await cycles.claim(f.owner, id); if (!claim) throw Error("Own report lease required");
  await cycles.settle(f.owner, id, claim.leaseId, { state: "ready", snapshot: { fetchedAt: new Date().toISOString(), includesVAT: true, includesSubscriptionDiscount: true, preliminary: true, totals: { impressions: "1000", clicks: "100", costKopecks: "1000000" } } });
  expect(await new BudgetHaltRecords(pool).prepare(f.owner, f.planId)).toMatchObject({ state: "recorded" });
  await new BudgetHaltSchedule(pool, true).schedule();
  const pending = (await pool.query("SELECT id FROM jobs WHERE owner_id=$1 AND payload->>'action'='protective_stop'", [f.owner])).rows[0];
  expect(pending).toBeDefined();
  const job = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [pending.id, randomUUID()])).rows[0]!;
  expect(await new BudgetHaltWorker(pool, draftConfig, f.fetcher).run(job)).toBe(true);
  expect(f.mutations.map(m => [m.service, m.method])).toEqual([["campaigns", "suspend"]]);
  expect(f.provider.campaigns[0]!.State).toBe("SUSPENDED");
  expect((await pool.query("SELECT reserved_kopecks::text FROM budget_plans WHERE id=$1", [f.planId])).rows[0].reserved_kopecks).toBe("1000000");
});
