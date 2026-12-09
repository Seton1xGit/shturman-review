import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { transaction } from "../src/server/db";
import { finishBudgetReview, type Job } from "../src/server/jobs/store";
import { CampaignPreparations } from "../src/server/campaigns/preparations";
import { CampaignFinancialPlans } from "../src/server/campaigns/financial-plans";
import { financialDraftFixture } from "./helpers/financial-draft-fixture";

let pool: Pool, preparations: CampaignPreparations;
const owners: string[] = [];
beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: database, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
  preparations = new CampaignPreparations(pool);
}, 120000);
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-18T10:00:00Z")); });
afterEach(async () => { vi.useRealTimers(); await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

async function fixture() {
  const f = await financialDraftFixture(pool, owners);
  const revision = (await pool.query("SELECT revision FROM campaign_drafts WHERE id=$1", [f.draftId])).rows[0].revision;
  return { ...f, input: { planId: f.planId, expectedDraftRevision: revision, operationId: randomUUID() } };
}

async function currentJob(id: string): Promise<Job> {
  const token = randomUUID();
  return (await pool.query<Job>(`UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds'
    WHERE id=(SELECT job_id FROM campaign_preparations WHERE id=$1) RETURNING id,owner_id,kind,payload,lease_token,attempts`, [id, token])).rows[0]!;
}

describe("Сохранённая подготовка владельца", () => {
  it("чтение не создаёт ни намерения, ни нового задания, ни резерва", async () => {
    const f = await fixture();
    const before = (await pool.query("SELECT count(*)::int count FROM jobs WHERE owner_id=$1", [f.owner])).rows[0].count;
    const view = await preparations.read(f.owner, f.planId);
    expect(view).toMatchObject({ id: null, planId: f.planId, state: "not_started", canSpend: false, blockers: [] });
    expect((await pool.query("SELECT count(*)::int count FROM campaign_preparations WHERE owner_id=$1", [f.owner])).rows[0].count).toBe(0);
    expect((await pool.query("SELECT count(*)::int count FROM jobs WHERE owner_id=$1", [f.owner])).rows[0].count).toBe(before);
    expect((await pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0].reserved_kopecks).toBe("1000000");
  });

  it("принимает один запрос атомарно, сохраняя прежний расчёт и внутренние номера", async () => {
    const f = await fixture(), view = await preparations.start(f.owner, f.input);
    expect(view).toMatchObject({ planId: f.planId, state: "queued", canSpend: false, reservedKopecks: "1000000" });
    const row = (await pool.query("SELECT * FROM campaign_preparations WHERE id=$1", [view.id])).rows[0];
    expect(row).toMatchObject({ owner_id: f.owner, draft_id: f.draftId, draft_revision: f.input.expectedDraftRevision, publication_id: f.publication.id, financial_plan_id: f.financial.id, generation: 1 });
    expect((await pool.query("SELECT kind,payload,state FROM jobs WHERE id=$1", [row.job_id])).rows[0])
      .toEqual({ kind: "campaign_prepare", payload: { preparationId: view.id }, state: "pending" });
    expect((await preparations.start(f.owner, f.input)).id).toBe(view.id);
    expect((await pool.query("SELECT count(*)::int count FROM budget_reservations WHERE plan_id=$1 AND released_at IS NULL", [f.planId])).rows[0].count).toBe(1);
  });

  it("ставит новую подготовку в очередь без публикации и без денег до обработки", async () => {
    const f = await fixture();
    await new CampaignFinancialPlans(pool).cancel(f.owner, f.financial.id);
    await pool.query("DELETE FROM campaign_publications WHERE id=$1", [f.publication.id]);
    const view = await preparations.start(f.owner, f.input);
    expect(view).toMatchObject({ state: "queued", reservedKopecks: "0" });
    expect((await pool.query("SELECT publication_id,financial_plan_id,execution_id FROM campaign_preparations WHERE id=$1", [view.id])).rows[0])
      .toEqual({ publication_id: null, financial_plan_id: null, execution_id: null });
    expect((await pool.query("SELECT count(*)::int count FROM campaign_publications WHERE owner_id=$1", [f.owner])).rows[0].count).toBe(0);
  });

  it("конкурирующие повторы не создают вторую задачу", async () => {
    const f = await fixture();
    const results = await Promise.all([preparations.start(f.owner, f.input), preparations.start(f.owner, f.input)]);
    expect(results[0].id).toBe(results[1].id);
    expect((await pool.query("SELECT count(*)::int count FROM jobs WHERE owner_id=$1 AND kind='campaign_prepare'", [f.owner])).rows[0].count).toBe(1);
    await expect(preparations.start(f.owner, { ...f.input, operationId: randomUUID() })).rejects.toMatchObject({ status: 409 });
  });

  it("другой владелец не видит бюджет и не использует чужой номер операции", async () => {
    const a = await fixture(), b = await fixture();
    await expect(preparations.read(b.owner, a.planId)).rejects.toMatchObject({ status: 404 });
    await expect(preparations.start(b.owner, a.input)).rejects.toMatchObject({ status: 404 });
    const first = await preparations.start(a.owner, a.input);
    const second = await preparations.start(b.owner, { ...b.input, operationId: a.input.operationId });
    expect(second.id).not.toBe(first.id);
    await expect(preparations.cancel(b.owner, first.id!)).rejects.toMatchObject({ status: 404 });
  });

  it("отвергает повтор ключа с другой версией и готовые рекламные параметры", async () => {
    const f = await fixture(); await preparations.start(f.owner, f.input);
    await expect(preparations.start(f.owner, { ...f.input, expectedDraftRevision: f.input.expectedDraftRevision + 1 })).rejects.toMatchObject({ status: 409 });
    await expect(preparations.start(f.owner, { ...f.input, campaigns: [] })).rejects.toBeDefined();
  });

  it.each(["draft", "geography", "analytics", "past"])("не ставит непригодный источник в очередь: %s", async reason => {
    const f = await fixture();
    if (reason === "draft") await pool.query("UPDATE campaign_drafts SET status='draft',approved_at=NULL WHERE id=$1", [f.draftId]);
    if (reason === "geography") await pool.query("DELETE FROM business_direct_regions WHERE business_id=$1", [f.businessId]);
    if (reason === "analytics") await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1", [f.businessId]);
    if (reason === "past") vi.setSystemTime(new Date("2026-11-19T10:00:00Z"));
    expect((await preparations.read(f.owner, f.planId)).blockers.length).toBeGreaterThan(0);
    await expect(preparations.start(f.owner, f.input)).rejects.toMatchObject({ status: 409 });
    expect((await pool.query("SELECT count(*)::int count FROM jobs WHERE owner_id=$1 AND kind='campaign_prepare'", [f.owner])).rows[0].count).toBe(0);
  });

  it("после перезапуска экземпляра сохраняет ту же работу и не раскрывает внутренние данные", async () => {
    const f = await fixture(), initial = await preparations.start(f.owner, f.input);
    const view = await new CampaignPreparations(pool).read(f.owner, f.planId);
    expect(view.id).toBe(initial.id);
    for (const secret of ["snapshot", "source_hash", "tokens_envelope", "publication_operation_id", "financial_plan_id", "execution_id", "fixture-token"])
      expect(JSON.stringify(view)).not.toContain(secret);
  });

  it("пропускает действующее право только своей задачи подготовки", async () => {
    const f = await fixture(), initial = await preparations.start(f.owner, f.input), job = await currentJob(initial.id!);
    const result = await transaction(pool, client => preparations.guard(client, f.owner, initial.id!, job));
    expect(result.row.id).toBe(initial.id);
    await expect(transaction(pool, client => preparations.guard(client, f.owner, initial.id!, { ...job, lease_token: randomUUID() }))).rejects.toMatchObject({ status: 409 });
    await expect(transaction(pool, client => preparations.guard(client, f.owner, initial.id!, { ...job, kind: "budget_review" }))).rejects.toMatchObject({ status: 409 });
  });

  it("не отправляет подготовку в прежний обработчик проверки бюджета", async () => {
    const f = await fixture(), initial = await preparations.start(f.owner, f.input), job = await currentJob(initial.id!);
    await expect(finishBudgetReview(pool, job)).rejects.toMatchObject({ status: 400 });
    expect((await pool.query("SELECT state FROM jobs WHERE id=$1", [job.id])).rows[0].state).toBe("running");
    expect((await pool.query("SELECT count(*)::int count FROM audit_events WHERE owner_id=$1 AND event_key=$2", [f.owner, `job:${job.id}`])).rows[0].count).toBe(0);
  });

  it("отменяет очередь, не выдавая сохранённый резерв за возвращённые деньги", async () => {
    const f = await fixture(), initial = await preparations.start(f.owner, f.input), job = await currentJob(initial.id!);
    const cancelled = await preparations.cancel(f.owner, initial.id!);
    expect(cancelled).toMatchObject({ state: "cancelled", reservedKopecks: "1000000", canRetry: false, canSpend: false });
    expect((await preparations.cancel(f.owner, initial.id!)).id).toBe(initial.id);
    expect((await pool.query("SELECT state,lease_token FROM jobs WHERE id=$1", [job.id])).rows[0]).toEqual({ state: "failed", lease_token: null });
    await expect(transaction(pool, client => preparations.guard(client, f.owner, initial.id!, job))).rejects.toMatchObject({ status: 409 });
  });

  it("повторяет завершённую задачу с прежними этапами и отвергает прежнее право", async () => {
    const f = await fixture(), initial = await preparations.start(f.owner, f.input), previous = await currentJob(initial.id!);
    const before = (await pool.query("SELECT * FROM campaign_preparations WHERE id=$1", [initial.id])).rows[0];
    await pool.query("UPDATE jobs SET state='failed',lease_token=NULL,lease_until=NULL,finished_at=now() WHERE id=$1", [previous.id]);
    expect((await preparations.read(f.owner, f.planId)).canRetry).toBe(true);
    const retried = await preparations.retry(f.owner, initial.id!);
    expect(retried).toMatchObject({ id: initial.id, state: "queued", canRetry: false });
    const after = (await pool.query("SELECT * FROM campaign_preparations WHERE id=$1", [initial.id])).rows[0];
    for (const key of ["source_hash", "publication_operation_id", "financial_operation_id", "execution_operation_id", "publication_id", "financial_plan_id"])
      expect(after[key]).toEqual(before[key]);
    expect(after.job_id).not.toBe(previous.id); expect(after.generation).toBe(2);
    await expect(transaction(pool, client => preparations.guard(client, f.owner, initial.id!, previous))).rejects.toMatchObject({ status: 409 });
    await expect(preparations.retry(f.owner, initial.id!)).rejects.toMatchObject({ status: 409 });
  });

  it("изменение аналитики делает прежнюю подготовку устаревшей без освобождения резерва", async () => {
    const f = await fixture(), initial = await preparations.start(f.owner, f.input), job = await currentJob(initial.id!);
    await pool.query("UPDATE metrika_connections SET tokens_envelope='changed-fixture' WHERE business_id=$1", [f.businessId]);
    expect((await preparations.read(f.owner, f.planId))).toMatchObject({ state: "stale", reservedKopecks: "1000000", canSpend: false });
    await expect(transaction(pool, client => preparations.guard(client, f.owner, initial.id!, job))).rejects.toMatchObject({ status: 409 });
  });

  it.each(["cancel", "analytics"])("не создаёт резерв после изменения во время финансового запроса: %s", async reason => {
    const f = await fixture();
    await new CampaignFinancialPlans(pool).cancel(f.owner, f.financial.id);
    const initial = await preparations.start(f.owner, f.input), job = await currentJob(initial.id!);
    const stored = (await pool.query("SELECT * FROM campaign_preparations WHERE id=$1", [initial.id])).rows[0];
    const raw = (await pool.query("SELECT snapshot->'financials' data FROM campaign_financial_plans WHERE id=$1", [f.financial.id])).rows[0].data;
    for (const key of Object.keys(raw.limits)) raw.limits[key] = BigInt(raw.limits[key]);
    const reader = vi.fn(async () => {
      if (reason === "cancel") await preparations.cancel(f.owner, initial.id!);
      else await pool.query("UPDATE metrika_connections SET tokens_envelope='changed-during-financial-read' WHERE business_id=$1", [f.businessId]);
      return raw;
    });
    await expect(new CampaignFinancialPlans(pool, reader).prepare(f.owner,
      { publicationId: f.publication.id, operationId: stored.financial_operation_id },
      client => preparations.guard(client, f.owner, initial.id!, job).then(() => undefined))).rejects.toMatchObject({ status: 409 });
    expect(reader).toHaveBeenCalledTimes(1);
    expect((await pool.query("SELECT count(*)::int count FROM budget_reservations WHERE plan_id=$1 AND released_at IS NULL", [f.planId])).rows[0].count).toBe(0);
    expect((await pool.query("SELECT count(*)::int count FROM campaign_financial_plans WHERE owner_id=$1 AND operation_id=$2", [f.owner, stored.financial_operation_id])).rows[0].count).toBe(0);
    expect((await pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0].reserved_kopecks).toBe("0");
  });

  it("ошибка записи намерения откатывает его задание и историю", async () => {
    const f = await fixture(), suffix = randomUUID().replaceAll("-", ""), fn = `test_preparation_failure_${suffix}`, trigger = `preparation_failure_${suffix}`;
    await pool.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.owner_id='${f.owner}' THEN RAISE EXCEPTION 'Injected preparation write failure'; END IF; RETURN NEW; END $$`);
    try {
      await pool.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON campaign_preparations FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
      await expect(preparations.start(f.owner, f.input)).rejects.toThrow("Injected preparation write failure");
      expect((await pool.query("SELECT count(*)::int count FROM jobs WHERE owner_id=$1 AND kind='campaign_prepare'", [f.owner])).rows[0].count).toBe(0);
      expect((await pool.query("SELECT count(*)::int count FROM campaign_preparations WHERE owner_id=$1", [f.owner])).rows[0].count).toBe(0);
      expect((await pool.query("SELECT count(*)::int count FROM audit_events WHERE owner_id=$1 AND kind='campaign_preparation_queued'", [f.owner])).rows[0].count).toBe(0);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON campaign_preparations`);
      await pool.query(`DROP FUNCTION ${fn}()`);
    }
    expect((await preparations.start(f.owner, f.input)).state).toBe("queued");
  });

  it("связи и исходные ключи защищены самой базой", async () => {
    const a = await fixture(), b = await fixture(), first = await preparations.start(a.owner, a.input), second = await preparations.start(b.owner, b.input);
    await expect(pool.query("UPDATE campaign_preparations SET source_hash=$2 WHERE id=$1", [first.id, "a".repeat(64)])).rejects.toMatchObject({ code: "23514" });
    await expect(pool.query("UPDATE campaign_preparations SET financial_plan_id=$2 WHERE id=$1", [first.id, b.financial.id])).rejects.toBeDefined();
    const otherJob = (await pool.query("SELECT job_id FROM campaign_preparations WHERE id=$1", [second.id])).rows[0].job_id;
    await expect(pool.query("UPDATE campaign_preparations SET job_id=$2,generation=generation+1 WHERE id=$1", [first.id, otherJob])).rejects.toBeDefined();
    await expect(pool.query("UPDATE campaign_preparations SET execution_operation_id=$2 WHERE id=$1", [first.id, randomUUID()])).rejects.toMatchObject({ code: "23514" });
  });
});
