import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { campaignControlFixture } from "./helpers/campaign-control-fixture";

let pool: Pool; const owners: string[] = [];
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllEnvs();
  await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]);
});
afterAll(async () => { await pool?.end(); });

it("keeps a preparation made with a stale application clock expired after clock recovery", async () => {
  const f = await campaignControlFixture(pool, owners);
  const before = (await pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0];
  const command = () => ({ operationId: randomUUID(), executionId: f.executionId, campaignId: f.campaignId,
    kind: "launch", explanation: "Проверка срока подготовки и восстановления часов" });
  vi.setSystemTime(new Date(f.now.getTime() - 6 * 60000));
  const old = await f.worker.prepare(f.owner, command());
  const timestamps = (await pool.query<{ expires: Date; now: Date }>(
    "SELECT (specification->>'expiresAt')::timestamptz expires,clock_timestamp() now FROM campaign_control_operations WHERE id=$1", [old.id])).rows[0]!;
  expect(timestamps.expires.getTime()).toBeLessThan(timestamps.now.getTime());
  expect((await f.worker.run(f.owner, old.id)).state).toBe("cancelled");
  expect(f.mutations).toEqual([]);
  vi.setSystemTime((await pool.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now);
  expect((await f.worker.run(f.owner, old.id)).state).toBe("cancelled");
  const fresh = await f.worker.prepare(f.owner, command());
  expect((await f.worker.run(f.owner, fresh.id)).state).toBe("verified");
  expect(f.mutations.map(m => m.method)).toEqual(["resume"]);
  expect((await pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0]).toEqual(before);
});
