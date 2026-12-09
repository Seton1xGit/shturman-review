import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { CampaignExecutionStore } from "../src/server/campaigns/execution-store";
import { CampaignFinancialPlans } from "../src/server/campaigns/financial-plans";
import { financialDraftFixture } from "./helpers/financial-draft-fixture";

let pool: Pool, store: CampaignExecutionStore;
const owners: string[] = [];
beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: database, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
  store = new CampaignExecutionStore(pool);
}, 120000);
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-18T10:00:00Z")); });
afterEach(async () => { vi.useRealTimers(); await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

describe("Черновики из закреплённого финансового плана", () => {
  it("готовит два канала без шага остановки и без второго резерва", async () => {
    const f = await financialDraftFixture(pool, owners);
    const result = await store.prepareFinancialDrafts(f.owner, f.input);
    expect(result.canSpend).toBe(false);
    expect(result.steps.map(step => [step.channel, step.kind])).toEqual([["network", "create_campaign"], ["search", "create_campaign"]]);
    expect((await pool.query("SELECT mode,financial_plan_id FROM campaign_executions WHERE id=$1", [result.id])).rows[0]).toEqual({ mode: "financial_drafts", financial_plan_id: f.financial.id });
    expect((await pool.query("SELECT reserved_kopecks::text amount,(SELECT count(*) FROM budget_reservations WHERE plan_id=$1) reservations FROM budget_plans WHERE id=$1", [f.planId])).rows[0]).toEqual({ amount: "1000000", reservations: "1" });
    for (const step of result.steps) {
      const saved = (await pool.query("SELECT params FROM campaign_execution_steps WHERE id=$1", [step.id])).rows[0].params;
      const original = f.financial.snapshot.requests.find(item => item.Campaigns[0]!.UnifiedCampaign.BiddingStrategy[step.channel === "search" ? "Search" : "Network"].BiddingStrategyType === "WB_MAXIMUM_CLICKS")!;
      expect({ ...saved.Campaigns[0], Name: original.Campaigns[0]!.Name }).toEqual(original.Campaigns[0]);
    }
  });
  it("сохраняет единственный разрешённый канал", async () => {
    const f = await financialDraftFixture(pool, owners, ["search"]);
    expect((await store.prepareFinancialDrafts(f.owner, f.input)).steps.map(step => step.channel)).toEqual(["search"]);
  });
  it("объединяет одновременный повтор и отвергает новую операцию занятой публикации", async () => {
    const f = await financialDraftFixture(pool, owners);
    const [a, b] = await Promise.all([store.prepareFinancialDrafts(f.owner, f.input), store.prepareFinancialDrafts(f.owner, f.input)]);
    expect(a.id).toBe(b.id);
    await expect(store.prepareFinancialDrafts(f.owner, { ...f.input, operationId: randomUUID() })).rejects.toMatchObject({ status: 409 });
  });
  it("не выдаёт чужой финансовый план и не принимает готовые запросы", async () => {
    const f = await financialDraftFixture(pool, owners);
    await expect(store.prepareFinancialDrafts(`${f.owner}-other`, f.input)).rejects.toMatchObject({ status: 404 });
    await expect(store.prepareFinancialDrafts(f.owner, { ...f.input, campaigns: [] })).rejects.toThrow();
  });
  it("не использует отменённый расчёт", async () => {
    const f = await financialDraftFixture(pool, owners);
    await new CampaignFinancialPlans(pool).cancel(f.owner, f.financial.id);
    await expect(store.prepareFinancialDrafts(f.owner, f.input)).rejects.toMatchObject({ status: 409 });
    expect((await pool.query("SELECT count(*) FROM campaign_executions WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("0");
  });
  it.each(["analytics", "direct"])("отвергает смену источника перед сохранением: %s", async kind => {
    const f = await financialDraftFixture(pool, owners);
    if (kind === "analytics") await pool.query("UPDATE metrika_connections SET counter_id=124 WHERE business_id=$1", [f.businessId]);
    else await pool.query("UPDATE direct_connections SET tokens_envelope='renewed-fixture' WHERE owner_id=$1", [f.owner]);
    await expect(store.prepareFinancialDrafts(f.owner, f.input)).rejects.toMatchObject({ status: 409 });
  });
  it("не переносит прошедшую дату и не применяет истёкшую политику", async () => {
    const f = await financialDraftFixture(pool, owners);
    vi.setSystemTime(new Date("2026-11-20T10:00:00Z"));
    await expect(store.prepareFinancialDrafts(f.owner, f.input)).rejects.toMatchObject({ status: 409 });
    vi.setSystemTime(new Date("2027-01-01T10:00:00Z"));
    await expect(store.prepareFinancialDrafts(f.owner, f.input)).rejects.toMatchObject({ status: 409 });
  });
  it("перепроверяет аналитику перед выдачей права отправки", async () => {
    const f = await financialDraftFixture(pool, owners), execution = await store.prepareFinancialDrafts(f.owner, f.input), lease = await store.claim(f.owner, execution.id);
    await pool.query("UPDATE metrika_connections SET counter_id=124 WHERE business_id=$1", [f.businessId]);
    await expect(store.dispatch(f.owner, execution.id, execution.steps[0]!.id, lease.leaseToken)).rejects.toMatchObject({ status: 409 });
    expect((await store.read(f.owner, execution.id)).steps[0]!.state).toBe("prepared");
  });
  it("требует сохранения активного резерва перед отправкой", async () => {
    const f = await financialDraftFixture(pool, owners), execution = await store.prepareFinancialDrafts(f.owner, f.input), lease = await store.claim(f.owner, execution.id);
    await pool.query("UPDATE budget_reservations SET released_at=now() WHERE id=$1", [f.financial.reservationId]);
    await expect(store.dispatch(f.owner, execution.id, execution.steps[0]!.id, lease.leaseToken)).rejects.toMatchObject({ status: 409 });
  });
  it("защищает режим и финансовую связь прямыми ограничениями базы", async () => {
    const f = await financialDraftFixture(pool, owners), execution = await store.prepareFinancialDrafts(f.owner, f.input);
    await expect(pool.query("UPDATE campaign_executions SET mode='technical',financial_plan_id=NULL WHERE id=$1", [execution.id])).rejects.toMatchObject({ code: "23514" });
    const other = await financialDraftFixture(pool, owners);
    await expect(pool.query("INSERT INTO campaign_executions(id,owner_id,publication_id,operation_id,source_hash,connection_id,connection_version,request_hash,active,mode,financial_plan_id) SELECT $1,owner_id,publication_id,$2,source_hash,connection_id,connection_version,request_hash,false,'financial_drafts',$3 FROM campaign_executions WHERE id=$4", [randomUUID(), randomUUID(), other.financial.id, execution.id])).rejects.toMatchObject({ code: "23503" });
  });
});
