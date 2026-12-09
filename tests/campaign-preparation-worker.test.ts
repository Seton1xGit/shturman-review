import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { CampaignPreparations } from "../src/server/campaigns/preparations";
import { CampaignPreparationWorker } from "../src/server/campaigns/preparation-worker";
import { CampaignFinancialPlans } from "../src/server/campaigns/financial-plans";
import { claimJob, finishBudgetReview, type Job } from "../src/server/jobs/store";
import { financialDraftFixture, draftConfig } from "./helpers/financial-draft-fixture";
import { preparationDirectProvider } from "./helpers/preparation-direct-provider";

let pool: Pool;
const owners: string[] = [];
beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: database, max: 8 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-18T10:00:00Z")); });
afterEach(async () => { vi.useRealTimers(); await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

async function nextPreparation(): Promise<Job> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const job = await claimJob(pool);
    if (!job) throw Error("Expected a saved job");
    if (job.kind === "campaign_prepare") return job;
    await finishBudgetReview(pool, job);
  }
  throw Error("Preparation was not claimed");
}

async function fixture() {
  const f = await financialDraftFixture(pool, owners), preparations = new CampaignPreparations(pool);
  await new CampaignFinancialPlans(pool).cancel(f.owner, f.financial.id);
  await pool.query("DELETE FROM campaign_publications WHERE id=$1", [f.publication.id]);
  const revision = (await pool.query("SELECT revision FROM campaign_drafts WHERE id=$1", [f.draftId])).rows[0].revision;
  const preparation = await preparations.start(f.owner, { planId: f.planId, expectedDraftRevision: revision, operationId: randomUUID() });
  const provider = preparationDirectProvider(), job = await nextPreparation();
  return { ...f, preparations, preparation, provider, job };
}

describe("Фоновая подготовка от сохранённой задачи до двух черновиков", () => {
  it("исполняет все этапы, сохраняет один резерв и завершает очередь атомарно", async () => {
    const f = await fixture(), worker = new CampaignPreparationWorker(pool, draftConfig, f.provider.fetcher);
    expect(await worker.run(f.job)).toBe(true);
    const view = await f.preparations.read(f.owner, f.planId);
    expect(view).toMatchObject({ state: "drafts_ready", canSpend: false, reservedKopecks: "1000000", progress: { completed: 8, total: 8 } });
    expect(f.provider.campaigns).toHaveLength(2); expect(f.provider.ads).toHaveLength(2);
    expect(f.provider.calls.filter(call => ["add", "update"].includes(call.method))).toHaveLength(8);
    expect(f.provider.calls.some(call => ["moderate", "resume", "suspend"].includes(call.method))).toBe(false);
    expect((await pool.query("SELECT state,lease_token FROM jobs WHERE id=$1", [f.job.id])).rows[0]).toEqual({ state: "succeeded", lease_token: null });
    expect((await pool.query("SELECT count(*)::int count FROM budget_reservations WHERE plan_id=$1 AND released_at IS NULL", [f.planId])).rows[0].count).toBe(1);
    expect(await worker.run(f.job)).toBe(false);
    expect(f.provider.campaigns).toHaveLength(2);
  });

  it("отмена во время финансового чтения не оставляет нового резерва", async () => {
    const f = await fixture();
    f.provider.control.before = async (service, method) => {
      if (service === "dictionaries" && method === "get") await f.preparations.cancel(f.owner, f.preparation.id!);
    };
    expect(await new CampaignPreparationWorker(pool, draftConfig, f.provider.fetcher).run(f.job)).toBe(false);
    expect((await f.preparations.read(f.owner, f.planId))).toMatchObject({ state: "cancelled", reservedKopecks: "0" });
    expect(f.provider.campaigns).toHaveLength(0);
  });

  it("истечение задачи перед отправкой не разрешает add даже с живым правом исполнения", async () => {
    const f = await fixture();
    f.provider.control.before = async (service, method) => {
      const linked = (await pool.query("SELECT execution_id FROM campaign_preparations WHERE id=$1", [f.preparation.id])).rows[0].execution_id;
      if (linked && service === "clients" && method === "get") await pool.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [f.job.id]);
    };
    expect(await new CampaignPreparationWorker(pool, draftConfig, f.provider.fetcher).run(f.job)).toBe(false);
    expect(f.provider.campaigns).toHaveLength(0);
    expect(f.provider.calls.some(call => call.method === "add")).toBe(false);
  });

  it("утраченный ответ после создания объявления не создаёт копию", async () => {
    const f = await fixture(); f.provider.control.lostService = "ads";
    expect(await new CampaignPreparationWorker(pool, draftConfig, f.provider.fetcher).run(f.job)).toBe(true);
    expect(f.provider.ads).toHaveLength(2);
    expect(f.provider.calls.filter(call => call.service === "ads" && call.method === "add")).toHaveLength(2);
  });

  it("во время сети продлевает оба действующих права, а после прохода освобождает исполнение", async () => {
    const f = await fixture(); let checked = false, extended = false;
    f.provider.control.before = async (service, method) => {
      if (checked || service !== "ads" || method !== "get" || f.provider.ads.length !== 1) return;
      checked = true;
      const executionId = (await pool.query("SELECT execution_id FROM campaign_preparations WHERE id=$1", [f.preparation.id])).rows[0].execution_id;
      await pool.query("UPDATE jobs SET lease_until=clock_timestamp()+interval '500 milliseconds' WHERE id=$1", [f.job.id]);
      await pool.query("UPDATE campaign_executions SET lease_until=clock_timestamp()+interval '500 milliseconds' WHERE id=$1", [executionId]);
      await new Promise(resolve => setTimeout(resolve, 700));
      const values = (await pool.query("SELECT j.lease_until>clock_timestamp()+interval '50 seconds' job,e.lease_until>clock_timestamp()+interval '50 seconds' execution FROM jobs j CROSS JOIN campaign_executions e WHERE j.id=$1 AND e.id=$2", [f.job.id, executionId])).rows[0];
      extended = values.job && values.execution;
    };
    expect(await new CampaignPreparationWorker(pool, draftConfig, f.provider.fetcher, { maxRunMs: 10000, renewEveryMs: 25 }).run(f.job)).toBe(true);
    expect(checked).toBe(true); expect(extended).toBe(true);
    expect((await pool.query("SELECT e.lease_token FROM campaign_executions e JOIN campaign_preparations p ON p.execution_id=e.id WHERE p.id=$1", [f.preparation.id])).rows[0].lease_token).toBeNull();
  });

  it("поздний ответ объявления сохраняется, а новый обработчик продолжает без копии", async () => {
    const f = await fixture(); let expired = false;
    f.provider.control.after = async (service, method) => {
      if (!expired && service === "ads" && method === "add") {
        expired = true; await pool.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [f.job.id]);
      }
    };
    expect(await new CampaignPreparationWorker(pool, draftConfig, f.provider.fetcher).run(f.job)).toBe(false);
    expect((await pool.query("SELECT count(*)::int count FROM campaign_execution_observations o JOIN campaign_execution_steps s ON s.id=o.step_id JOIN campaign_executions e ON e.id=s.execution_id WHERE e.owner_id=$1 AND s.kind='create_draft_ad' AND o.result->>'status'='applied'", [f.owner])).rows[0].count).toBe(1);
    const replacement = await nextPreparation();
    expect(replacement.id).toBe(f.job.id); expect(replacement.lease_token).not.toBe(f.job.lease_token);
    expect(await new CampaignPreparationWorker(pool, draftConfig, f.provider.fetcher).run(replacement)).toBe(true);
    expect(f.provider.ads).toHaveLength(2);
    expect(f.provider.calls.filter(call => call.service === "ads" && call.method === "add")).toHaveLength(2);
  });

  it("не повторяет add неизвестного результата после нового захвата очереди", async () => {
    const f = await fixture(); f.provider.control.lostService = "ads"; f.provider.control.lostBefore = true;
    const worker = new CampaignPreparationWorker(pool, draftConfig, f.provider.fetcher);
    expect(await worker.run(f.job)).toBe(false);
    await pool.query("UPDATE jobs SET run_after=clock_timestamp()-interval '1 second' WHERE id=$1", [f.job.id]);
    expect(await worker.run(await nextPreparation())).toBe(false);
    expect(f.provider.calls.filter(call => call.service === "ads" && call.method === "add")).toHaveLength(1);
    expect(f.provider.ads).toHaveLength(0);
    expect((await f.preparations.read(f.owner, f.planId)).state).toBe("attention");
  });

  it("позднее новое наблюдение снимает прежнюю готовность в чтении состояния", async () => {
    const f = await fixture();
    expect(await new CampaignPreparationWorker(pool, draftConfig, f.provider.fetcher).run(f.job)).toBe(true);
    const step = (await pool.query("SELECT s.* FROM campaign_execution_steps s JOIN campaign_preparations p ON p.execution_id=s.execution_id WHERE p.id=$1 AND s.kind='create_draft_ad' ORDER BY s.ordinal LIMIT 1", [f.preparation.id])).rows[0];
    const { CampaignExecutionStore } = await import("../src/server/campaigns/execution-store");
    await new CampaignExecutionStore(pool).observe(f.owner, step.execution_id, step.id, step.dispatch_id, { status: "unknown" });
    expect((await f.preparations.read(f.owner, f.planId))).toMatchObject({ state: "attention", canRetry: true, canSpend: false });
  });

  it("общий срок прерывает ожидание сети и не выдаёт готовность", async () => {
    const f = await fixture(); let aborted = false;
    f.provider.control.before = async (service, method, signal) => {
      if (service !== "dictionaries" || method !== "get") return;
      await new Promise<void>((_resolve, reject) => {
        const stop = () => { aborted = true; reject(new Error("Fixture request aborted")); };
        if (signal?.aborted) stop(); else signal?.addEventListener("abort", stop, { once: true });
      });
    };
    const started = performance.now();
    expect(await new CampaignPreparationWorker(pool, draftConfig, f.provider.fetcher, { maxRunMs: 1000, renewEveryMs: 100 }).run(f.job)).toBe(false);
    expect(aborted).toBe(true); expect(performance.now() - started).toBeLessThan(10000);
    expect((await f.preparations.read(f.owner, f.planId)).state).toBe("attention");
    expect(f.provider.campaigns).toHaveLength(0);
    expect((await pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0].reserved_kopecks).toBe("0");
  });
});
