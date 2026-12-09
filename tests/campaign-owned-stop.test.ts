import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { campaignControlFixture } from "./helpers/campaign-control-fixture";

let pool: Pool;
const owners: string[] = [];
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 5 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllEnvs();
  await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]);
});
afterAll(async () => { await pool?.end(); });
const command = (f: Awaited<ReturnType<typeof campaignControlFixture>>, kind: "stop" | "launch" | "increase" = "stop") => ({
  operationId: randomUUID(), executionId: f.executionId, campaignId: f.campaignId, kind,
  explanation: "Остановка своей рекламы при недоступной аналитике",
});
async function loseAnalytics(f: Awaited<ReturnType<typeof campaignControlFixture>>) {
  await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]);
  await pool.query("UPDATE businesses SET name='Изменённое название бизнеса' WHERE id=$1", [f.businessId]);
  vi.stubEnv("AD_SPENDING_ENABLED", "false"); vi.stubEnv("YANDEX_DIRECT_VERIFIED_TERMS", "");
}

it("stops its exact owned campaign without Metrika, cost reports or unchanged business details", async () => {
  const f = await campaignControlFixture(pool, owners); f.provider.campaigns[0]!.State = "ON";
  const before = (await pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0];
  await loseAnalytics(f);
  const input = command(f), prepared = await f.worker.prepare(f.owner, input);
  expect(f.mutations).toEqual([]);
  expect((await f.worker.run(f.owner, prepared.id)).state).toBe("verified");
  expect(f.mutations).toEqual([{ service: "campaigns", method: "suspend", params: { SelectionCriteria: { Ids: [f.campaignId] } } }]);
  expect((await f.worker.prepare(f.owner, input)).id).toBe(prepared.id);
  await f.worker.run(f.owner, prepared.id); expect(f.mutations).toHaveLength(1);
  expect((await pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0]).toEqual(before);
  await expect(f.worker.prepare(f.owner, command(f, "launch"))).rejects.toThrow();
  await expect(f.worker.prepare(f.owner, { ...command(f, "increase"), targetSpendLimitMicros: 9000000000 })).rejects.toThrow();
});

it("allows stopping after the financial and advertising period have ended", async () => {
  const f = await campaignControlFixture(pool, owners); f.provider.campaigns[0]!.State = "ON";
  vi.setSystemTime(new Date(f.now.getTime() + 8 * 86400000)); await loseAnalytics(f);
  const p = await f.worker.prepare(f.owner, command(f));
  expect((await f.worker.run(f.owner, p.id)).state).toBe("verified");
  expect(f.mutations.map(m => m.method)).toEqual(["suspend"]);
});

it("keeps reading a possibly applied stop after analytics is lost without sending it twice", async () => {
  const f = await campaignControlFixture(pool, owners); f.provider.campaigns[0]!.State = "ON";
  const p = await f.worker.prepare(f.owner, command(f)); f.control.lose = true;
  expect((await f.worker.run(f.owner, p.id)).state).toBe("unknown");
  await loseAnalytics(f); f.control.lose = false;
  expect((await f.worker.run(f.owner, p.id)).state).toBe("verified");
  expect(f.mutations.map(m => m.method)).toEqual(["suspend"]);
});

it("does not stop when the Direct account is disconnected after preparation", async () => {
  const f = await campaignControlFixture(pool, owners); f.provider.campaigns[0]!.State = "ON";
  const p = await f.worker.prepare(f.owner, command(f));
  await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]);
  await expect(f.worker.run(f.owner, p.id)).rejects.toThrow();
  expect(f.mutations).toEqual([]);
});

it("rejects another owner's exact campaign identifier", async () => {
  const f = await campaignControlFixture(pool, owners); await loseAnalytics(f);
  await expect(f.worker.prepare(randomUUID(), command(f))).rejects.toThrow();
  expect(f.mutations).toEqual([]);
});
