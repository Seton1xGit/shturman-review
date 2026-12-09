import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { transaction } from "../src/server/db";
import { renewJob, finishJob, requireJobLease, failJob, finishBudgetReview, type Job } from "../src/server/jobs/store";
import { CampaignExecutionStore } from "../src/server/campaigns/execution-store";
import { CampaignFinancialPlans } from "../src/server/campaigns/financial-plans";
import type { DirectFinancialSnapshot } from "../src/server/integrations/direct-financials";
import { financialDraftFixture } from "./helpers/financial-draft-fixture";

let pool: Pool;
const owners: string[] = [];
beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: database, max: 5 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-18T10:00:00Z")); });
afterEach(async () => { vi.useRealTimers(); await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

async function runningJob(owner: string): Promise<Job> {
  const id = randomUUID(), token = randomUUID();
  await pool.query(`INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload,state,attempts,lease_token,lease_until)
    VALUES($1,$2,'budget_review',$4,'{}','running',1,$3,clock_timestamp()+interval '60 seconds')`, [id, owner, token, `lease:${id}`]);
  return { id, owner_id: owner, kind: "budget_review", payload: {}, lease_token: token, attempts: 1 };
}

async function ownerOnly() {
  const owner = `preparation-lease-${randomUUID()}`; owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Lease fixture\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
  return owner;
}

/** Keep the row unchanged while a waiting statement crosses the actual database deadline. */
async function whileLeaseExpires<T>(table: "jobs" | "campaign_executions", id: string, action: () => Promise<T>): Promise<T> {
  const holder = await pool.connect();
  let pending: Promise<{ value: T } | { error: unknown }> | undefined;
  try {
    await pool.query(`UPDATE ${table} SET lease_until=clock_timestamp()+interval '3 seconds' WHERE id=$1`, [id]);
    await holder.query("BEGIN");
    const pid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() pid")).rows[0]!.pid;
    await holder.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [id]);
    pending = action().then(value => ({ value }), error => ({ error }));
    let blocked = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      blocked = (await pool.query<{ blocked: boolean }>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) blocked", [pid])).rows[0]!.blocked;
      if (blocked) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(blocked).toBe(true);
    await pool.query("SELECT pg_sleep(3.1)");
    await holder.query("COMMIT");
    const result = await pending;
    if ("error" in result) throw result.error;
    return result.value;
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    await pending;
  }
}

describe("Права фоновой подготовки", () => {
  it.each(["renew", "finish", "guard", "fail"])("повторно проверяет время после ожидания блокировки задачи: %s", async action => {
    const job = await runningJob(await ownerOnly());
    const perform: () => Promise<boolean | void> = action === "renew" ? () => renewJob(pool, job)
      : action === "finish" ? () => finishJob(pool, job)
      : action === "fail" ? () => failJob(pool, job)
      : () => transaction(pool, client => requireJobLease(client, job));
    if (action === "guard") await expect(whileLeaseExpires("jobs", job.id, perform)).rejects.toMatchObject({ status: 409 });
    else expect(await whileLeaseExpires("jobs", job.id, perform)).toBe(false);
  });

  it("не сохраняет результат проверки бюджета после ожидания истёкшего права", async () => {
    const f = await financialDraftFixture(pool, owners), job = await runningJob(f.owner);
    job.payload = { planId: f.planId };
    await pool.query("UPDATE jobs SET payload=$2 WHERE id=$1", [job.id, JSON.stringify(job.payload)]);
    expect(await whileLeaseExpires("jobs", job.id, () => finishBudgetReview(pool, job))).toBe(false);
    expect((await pool.query("SELECT count(*)::int count FROM audit_events WHERE owner_id=$1 AND event_key=$2", [f.owner, `job:${job.id}`])).rows[0].count).toBe(0);
  });

  it("не продлевает исполнение, срок которого прошёл во время блокировки", async () => {
    const f = await financialDraftFixture(pool, owners), store = new CampaignExecutionStore(pool);
    const execution = await store.prepareFinancialDrafts(f.owner, f.input), lease = await store.claim(f.owner, execution.id);
    expect(await whileLeaseExpires("campaign_executions", execution.id, () => store.renew(f.owner, execution.id, lease.leaseToken))).toBe(false);
  });

  it("продлевает живую задачу, не меняя попытку, токен и данные", async () => {
    const job = await runningJob(await ownerOnly());
    expect(await renewJob(pool, job)).toBe(true);
    const row = (await pool.query("SELECT attempts,lease_token,payload,lease_until>clock_timestamp()+interval '50 seconds' extended FROM jobs WHERE id=$1", [job.id])).rows[0];
    expect(row).toEqual({ attempts: 1, lease_token: job.lease_token, payload: {}, extended: true });
    await expect(transaction(pool, client => requireJobLease(client, job))).resolves.toBeUndefined();
  });

  it.each(["expired", "replaced", "foreign", "finished"])("не оживляет право задачи: %s", async reason => {
    const job = await runningJob(await ownerOnly());
    if (reason === "expired") await pool.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [job.id]);
    if (reason === "replaced") await pool.query("UPDATE jobs SET lease_token=$2 WHERE id=$1", [job.id, randomUUID()]);
    if (reason === "finished") expect(await finishJob(pool, job)).toBe(true);
    const presented = reason === "foreign" ? { ...job, owner_id: await ownerOnly() } : job;
    expect(await renewJob(pool, presented)).toBe(false);
    expect(await finishJob(pool, presented)).toBe(false);
    await expect(transaction(pool, client => requireJobLease(client, presented))).rejects.toMatchObject({ status: 409 });
  });

  it("завершает задачу ровно один раз и убирает её право", async () => {
    const job = await runningJob(await ownerOnly());
    expect(await finishJob(pool, job)).toBe(true);
    expect(await finishJob(pool, job)).toBe(false);
    expect((await pool.query("SELECT state,lease_token,lease_until,last_error,finished_at IS NOT NULL finished FROM jobs WHERE id=$1", [job.id])).rows[0])
      .toEqual({ state: "succeeded", lease_token: null, lease_until: null, last_error: null, finished: true });
  });

  it("продлевает только живое неизменённое исполнение", async () => {
    const f = await financialDraftFixture(pool, owners), store = new CampaignExecutionStore(pool);
    const execution = await store.prepareFinancialDrafts(f.owner, f.input), lease = await store.claim(f.owner, execution.id);
    await pool.query("UPDATE campaign_executions SET lease_until=clock_timestamp()+interval '5 seconds' WHERE id=$1", [execution.id]);
    expect(await store.renew(f.owner, execution.id, lease.leaseToken)).toBe(true);
    expect((await pool.query("SELECT lease_until>clock_timestamp()+interval '50 seconds' extended, financial_plan_id,mode FROM campaign_executions WHERE id=$1", [execution.id])).rows[0])
      .toEqual({ extended: true, financial_plan_id: f.financial.id, mode: "financial_drafts" });
  });

  it.each(["expired", "replaced", "foreign", "cancelled"])("не оживляет исполнение: %s", async reason => {
    const f = await financialDraftFixture(pool, owners), store = new CampaignExecutionStore(pool);
    const execution = await store.prepareFinancialDrafts(f.owner, f.input), lease = await store.claim(f.owner, execution.id);
    if (reason === "expired") await pool.query("UPDATE campaign_executions SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [execution.id]);
    if (reason === "replaced") await pool.query("UPDATE campaign_executions SET lease_token=$2 WHERE id=$1", [execution.id, randomUUID()]);
    if (reason === "cancelled") await store.cancel(f.owner, execution.id);
    expect(await store.renew(reason === "foreign" ? await ownerOnly() : f.owner, execution.id, lease.leaseToken)).toBe(false);
  });
});

const financials: DirectFinancialSnapshot = {
  clientId: "123", countryId: 225, currency: "RUB", type: "CLIENT", vat: { raw: 22, unit: "unverified" }, channels: ["search", "network"],
  limits: { minDailyBudgetForPeriodMicros: 300000000n, maxDailyBudgetForPeriodMicros: 10000000000000n, minimumWeeklySpendLimitMicros: 300000000n },
};

describe("Проверка задачи внутри сохранения финансового резерва", () => {
  it.each(["expired", "replaced", "cancelled"])("не сохраняет деньги после сети: %s", async reason => {
    const f = await financialDraftFixture(pool, owners);
    await new CampaignFinancialPlans(pool).cancel(f.owner, f.financial.id);
    const job = await runningJob(f.owner), operationId = randomUUID();
    let calls = 0;
    const plans = new CampaignFinancialPlans(pool, async () => {
      calls++;
      if (reason === "expired") await pool.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [job.id]);
      if (reason === "replaced") await pool.query("UPDATE jobs SET lease_token=$2 WHERE id=$1", [job.id, randomUUID()]);
      if (reason === "cancelled") await pool.query("UPDATE jobs SET state='failed',lease_token=NULL,lease_until=NULL WHERE id=$1", [job.id]);
      return financials;
    });
    await expect(plans.prepare(f.owner, { publicationId: f.publication.id, operationId }, client => requireJobLease(client, job))).rejects.toMatchObject({ status: 409 });
    expect(calls).toBe(1);
    expect((await pool.query("SELECT count(*)::int count FROM campaign_financial_plans WHERE owner_id=$1 AND operation_id=$2", [f.owner, operationId])).rows[0].count).toBe(0);
    expect((await pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0].reserved_kopecks).toBe("0");
    expect((await pool.query("SELECT count(*)::int count FROM budget_reservations WHERE plan_id=$1 AND released_at IS NULL", [f.planId])).rows[0].count).toBe(0);
    expect((await pool.query("SELECT count(*)::int count FROM audit_events WHERE owner_id=$1 AND event_key=$2", [f.owner, `financial:prepared:${operationId}`])).rows[0].count).toBe(0);
  });

  it("проверяет право до чтения сети и для повторного результата", async () => {
    const f = await financialDraftFixture(pool, owners), job = await runningJob(f.owner);
    const operationId = (await pool.query("SELECT operation_id FROM campaign_financial_plans WHERE id=$1", [f.financial.id])).rows[0].operation_id;
    await pool.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [job.id]);
    const reader = vi.fn(async () => financials), plans = new CampaignFinancialPlans(pool, reader);
    await expect(plans.prepare(f.owner, { publicationId: f.publication.id, operationId }, client => requireJobLease(client, job))).rejects.toMatchObject({ status: 409 });
    await new CampaignFinancialPlans(pool).cancel(f.owner, f.financial.id);
    await expect(plans.prepare(f.owner, { publicationId: f.publication.id, operationId: randomUUID() }, client => requireJobLease(client, job))).rejects.toMatchObject({ status: 409 });
    expect(reader).not.toHaveBeenCalled();
  });

  it("сохраняет один резерв при действующей задаче и её повторе", async () => {
    const f = await financialDraftFixture(pool, owners);
    await new CampaignFinancialPlans(pool).cancel(f.owner, f.financial.id);
    const job = await runningJob(f.owner), operationId = randomUUID(), reader = vi.fn(async () => financials);
    const plans = new CampaignFinancialPlans(pool, reader), guard = (client: import("pg").PoolClient) => requireJobLease(client, job);
    const result = await plans.prepare(f.owner, { publicationId: f.publication.id, operationId }, guard);
    expect((await plans.prepare(f.owner, { publicationId: f.publication.id, operationId }, guard)).id).toBe(result.id);
    expect(reader).toHaveBeenCalledTimes(1);
    expect((await pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0].reserved_kopecks).toBe("1000000");
    expect((await pool.query("SELECT count(*)::int count FROM budget_reservations WHERE plan_id=$1 AND released_at IS NULL", [f.planId])).rows[0].count).toBe(1);
  });
});
