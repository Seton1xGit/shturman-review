import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { CampaignSafetyStops } from "../src/server/campaigns/safety-stops";
import { CampaignSafetyWorker } from "../src/server/campaigns/safety-stop-worker";
import type { Job } from "../src/server/jobs/store";
import { campaignControlFixture } from "./helpers/campaign-control-fixture";
import { draftConfig } from "./helpers/financial-draft-fixture";
import { parseDirectJson } from "../src/server/integrations/direct-identifiers";
import { runWorker } from "../src/server/jobs/worker-loop";
import { CampaignSafetyExecution } from "../src/server/campaigns/safety-stop-execution";
import { financialDraftFixture } from "./helpers/financial-draft-fixture";
import { CampaignExecutionStore } from "../src/server/campaigns/execution-store";
import { CampaignExecutor } from "../src/server/campaigns/execution";
import { preparationDirectProvider } from "./helpers/preparation-direct-provider";
import { todayInTimeZone } from "../src/server/campaigns/budget-plan";
import { encryptToken } from "../src/server/auth/token-crypto";

let pool: Pool; const owners: string[] = [];
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Own test database required");
  pool = new Pool({ connectionString: url, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });
async function running(options: NonNullable<Parameters<typeof campaignControlFixture>[2]> = {}) {
  const f = await campaignControlFixture(pool, owners, options);
  const launch = await f.worker.prepare(f.owner, { operationId: randomUUID(), executionId: f.executionId, campaignId: f.campaignId, kind: "launch", explanation: "Запуск для технической проверки защиты" });
  expect((await f.worker.run(f.owner, launch.id)).state).toBe("verified"); f.mutations.splice(0); vi.useRealTimers(); return f;
}
async function claim(owner: string) {
  const row = (await pool.query<Job>(`UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds'
    WHERE id=(SELECT id FROM jobs WHERE owner_id=$1 AND payload->>'action'='safety_stop' AND state='pending' ORDER BY created_at LIMIT 1)
    RETURNING id,owner_id,kind,payload,lease_token,attempts`, [owner, randomUUID()])).rows[0];
  if (!row) throw Error("Own pending safety task required"); return row;
}

it("automatically stops a running campaign after analytics is lost without a cost report and preserves the reservation", async () => {
  const f = await running();
  await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]);
  const before = (await pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0];
  const schedule = new CampaignSafetyStops(pool);
  expect(await schedule.scheduleOwner(f.owner)).toBe(1);
  expect(await schedule.scheduleOwner(f.owner)).toBe(0);
  const job = await claim(f.owner), worker = new CampaignSafetyWorker(pool, draftConfig, f.fetcher);
  expect(await worker.run(job)).toBe(true);
  expect(f.mutations.map(m => [m.service, m.method])).toEqual([["campaigns", "suspend"]]);
  expect(f.provider.campaigns[0]!.State).toBe("SUSPENDED");
  await worker.run(job); expect(f.mutations).toHaveLength(1);
  expect((await pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0]).toEqual(before);
  expect((await pool.query("SELECT kind FROM audit_events WHERE owner_id=$1 AND kind='campaign_safety_stop_confirmed'", [f.owner])).rowCount).toBe(1);
});

it("stops the exact owned campaign even when its advertising settings were edited outside the service", async () => {
  const f = await running(); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  f.provider.campaigns[0]!.Name = "Внешнее изменение названия";
  await new CampaignSafetyStops(pool).scheduleOwner(f.owner);
  expect(await new CampaignSafetyWorker(pool, draftConfig, f.fetcher).run(await claim(f.owner))).toBe(true);
  expect(f.mutations.map(m => m.method)).toEqual(["suspend"]);
});

it("reads after a lost suspend reply and never sends it blindly a second time", async () => {
  const f = await running(); vi.stubEnv("AD_SPENDING_ENABLED", "false"); f.control.lose = true;
  await new CampaignSafetyStops(pool).scheduleOwner(f.owner);
  const worker = new CampaignSafetyWorker(pool, draftConfig, f.fetcher);
  expect(await worker.run(await claim(f.owner))).toBe(false); expect(f.mutations).toHaveLength(1);
  f.control.lose = false;
  expect(await worker.run(await claim(f.owner))).toBe(true);
  expect(f.mutations.map(m => m.method)).toEqual(["suspend"]);
  expect((await pool.query("SELECT kind FROM campaign_safety_receipts WHERE owner_id=$1 AND kind='unknown'", [f.owner])).rowCount).toBe(1);
});

it("does not transmit a stop if Direct access is revoked after its state read", async () => {
  const f = await running(); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  await new CampaignSafetyStops(pool).scheduleOwner(f.owner);
  const fetcher: typeof fetch = async (url, init) => {
    const response = await f.fetcher(url, init), body = parseDirectJson(String(init?.body)) as { method: string };
    if (new URL(String(url)).pathname.endsWith("/campaigns") && body.method === "get") {
      await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]);
    }
    return response;
  };
  expect(await new CampaignSafetyWorker(pool, draftConfig, fetcher).run(await claim(f.owner))).toBe(false);
  expect(f.mutations).toEqual([]);
  const status = (await new CampaignSafetyStops(pool).history(f.owner, f.businessId))[0]!;
  expect(status.access_available).toBe(false); expect(status.confirmed_at).toBeNull();
});

it("can use a renewed permission for the same exact advertising account", async () => {
  const f = await running(); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  await new CampaignSafetyStops(pool).scheduleOwner(f.owner);
  const connection = (await pool.query<{ id: string }>("SELECT id FROM direct_connections WHERE owner_id=$1", [f.owner])).rows[0]!;
  const token = encryptToken(JSON.stringify({ accessToken: "fixture-renewed-access" }), `${f.owner}:direct:tokens:${connection.id}`, draftConfig.encryptionKey);
  await pool.query("UPDATE direct_connections SET tokens_envelope=$2 WHERE owner_id=$1", [f.owner, token]);
  expect(await new CampaignSafetyWorker(pool, draftConfig, f.fetcher).run(await claim(f.owner))).toBe(true);
  expect(f.mutations.map(m => m.method)).toEqual(["suspend"]);
});

it("never substitutes another advertising account for the original one", async () => {
  const f = await running(); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  await new CampaignSafetyStops(pool).scheduleOwner(f.owner);
  await pool.query("UPDATE direct_connections SET client_id='456' WHERE owner_id=$1", [f.owner]);
  expect(await new CampaignSafetyWorker(pool, draftConfig, f.fetcher).run(await claim(f.owner))).toBe(false);
  expect(f.mutations).toEqual([]);
});

it("keeps ordinary fresh drafts usable while advertising spending is disabled", async () => {
  const f = await campaignControlFixture(pool, owners); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  expect(await new CampaignSafetyStops(pool).scheduleOwner(f.owner)).toBe(0);
  expect((await pool.query("SELECT id FROM campaign_safety_stops WHERE owner_id=$1", [f.owner])).rowCount).toBe(0);
  expect(f.mutations).toEqual([]);
});

it("does not send two stops when the same leased task is accidentally driven twice", async () => {
  const f = await running(); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  await new CampaignSafetyStops(pool).scheduleOwner(f.owner); const job = await claim(f.owner);
  await Promise.all([new CampaignSafetyWorker(pool, draftConfig, f.fetcher).run(job), new CampaignSafetyWorker(pool, draftConfig, f.fetcher).run(job)]);
  expect(f.mutations.map(m => m.method)).toEqual(["suspend"]);
});

it("checks again after external resumption without reusing an old confirmation or repeating unchanged history", async () => {
  const f = await running(); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  const stops = new CampaignSafetyStops(pool), worker = new CampaignSafetyWorker(pool, draftConfig, f.fetcher);
  await stops.scheduleOwner(f.owner); expect(await worker.run(await claim(f.owner))).toBe(true);
  f.provider.campaigns[0]!.State = "ON";
  await pool.query("UPDATE jobs SET finished_at=clock_timestamp()-interval '61 seconds' WHERE owner_id=$1 AND payload->>'action'='safety_stop'", [f.owner]);
  expect(await stops.scheduleOwner(f.owner)).toBe(1);
  expect(await worker.run(await claim(f.owner))).toBe(true);
  expect(f.mutations.map(m => m.method)).toEqual(["suspend", "suspend"]);
  expect((await pool.query("SELECT id FROM audit_events WHERE owner_id=$1 AND kind='campaign_safety_stop_confirmed'", [f.owner])).rowCount).toBe(1);
});

it("does not expose safety requirements belonging to another owner", async () => {
  const f = await running(); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  await new CampaignSafetyStops(pool).scheduleOwner(f.owner);
  expect(await new CampaignSafetyStops(pool).history(randomUUID(), f.businessId)).toEqual([]);
});

it("stops a verified own campaign whose remaining preparation was cancelled before any ad was created", async () => {
  const startsOn = todayInTimeZone("Europe/Moscow", new Date(Date.now() + 86400000));
  const endsOn = todayInTimeZone("Europe/Moscow", new Date(Date.now() + 7 * 86400000));
  const f = await financialDraftFixture(pool, owners, ["search"], { startsOn, endsOn });
  const provider = preparationDirectProvider(), journal = new CampaignExecutionStore(pool);
  const run = await journal.prepareFinancialDrafts(f.owner, f.input), lease = await journal.claim(f.owner, run.id);
  const step = run.steps.find(s => s.kind === "create_campaign")!;
  await new CampaignExecutor(pool, draftConfig, provider.fetcher).step(f.owner, run.id, step.id, lease.leaseToken);
  await pool.query("UPDATE campaign_executions SET cancel_requested=true WHERE id=$1", [run.id]);
  provider.campaigns[0]!.State = "ON"; const writes: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    const body = parseDirectJson(String(init?.body)) as { method: string; params: { SelectionCriteria: { Ids: (string | number)[] } } };
    if (new URL(String(url)).pathname.endsWith("/campaigns") && body.method === "suspend") {
      expect(body.params.SelectionCriteria.Ids.map(String)).toEqual([String(provider.campaigns[0]!.Id)]);
      writes.push(body.method); provider.campaigns[0]!.State = "SUSPENDED";
      return Response.json({ result: { SuspendResults: [{ Id: provider.campaigns[0]!.Id }] } });
    }
    return provider.fetcher(url, init);
  };
  expect(provider.ads).toHaveLength(0);
  expect(await new CampaignSafetyStops(pool).scheduleOwner(f.owner)).toBe(1);
  expect(await new CampaignSafetyWorker(pool, draftConfig, fetcher).run(await claim(f.owner))).toBe(true);
  expect(writes).toEqual(["suspend"]);
});

it("uses the period ending as a separate cause rather than inventing a budget-exceeded report", async () => {
  const f = await running();
  const after = new Date(f.now.getTime() + 8 * 86400000);
  expect(await new CampaignSafetyStops(pool, () => after).scheduleOwner(f.owner)).toBe(1);
  const row = (await pool.query("SELECT reason FROM campaign_safety_stops WHERE owner_id=$1", [f.owner])).rows[0]!;
  expect(row.reason).toBe("period_ended");
  expect(await new CampaignSafetyWorker(pool, draftConfig, f.fetcher).run(await claim(f.owner))).toBe(true);
});

it("rejects expired request permissions both in the service and directly in PostgreSQL", async () => {
  const f = await running(); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  await new CampaignSafetyStops(pool).scheduleOwner(f.owner);
  const job = await claim(f.owner), store = new CampaignSafetyExecution(pool);
  const q = await store.permit(job, String(f.campaignId), "account");
  await pool.query("SELECT pg_sleep(26)");
  expect(await store.transmit(job, q)).toBe(false);
  await expect(pool.query("INSERT INTO campaign_safety_transmissions(permit_id,owner_id,business_id) VALUES($1,$2,$3)", [q.id, f.owner, f.businessId])).rejects.toThrow();
  expect(f.mutations).toEqual([]);
});

it("refuses a forged campaign number and rewriting or deleting its own saved safety proof", async () => {
  const f = await running(); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  await new CampaignSafetyStops(pool).scheduleOwner(f.owner);
  const row = (await pool.query("SELECT id FROM campaign_safety_stops WHERE owner_id=$1", [f.owner])).rows[0]!;
  await expect(pool.query(`INSERT INTO campaign_safety_stops(id,owner_id,business_id,plan_id,execution_id,step_id,campaign_id,client_id,incident_hash,reason,proof)
    SELECT $2,owner_id,business_id,plan_id,execution_id,step_id,campaign_id+1,client_id,repeat('b',64),reason,proof FROM campaign_safety_stops WHERE id=$1`, [row.id, randomUUID()])).rejects.toThrow();
  await expect(pool.query("UPDATE campaign_safety_stops SET reason='period_ended' WHERE id=$1", [row.id])).rejects.toThrow();
  await expect(pool.query("DELETE FROM campaign_safety_stops WHERE id=$1", [row.id])).rejects.toThrow();
  expect((await pool.query("SELECT id FROM campaign_safety_stops WHERE owner_id=$1", [f.owner])).rowCount).toBe(1);
});

it("rolls back the requirement and queue when writing the explanation fails", async () => {
  const f = await running(); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  const name = "fixture_safety_" + randomUUID().replaceAll("-", "");
  await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.owner_id='${f.owner}' AND NEW.kind='campaign_safety_stop_required' THEN RAISE EXCEPTION 'fixture audit failure'; END IF;
    RETURN NEW; END $$; CREATE TRIGGER ${name} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${name}();`);
  try {
    await expect(new CampaignSafetyStops(pool).scheduleOwner(f.owner)).rejects.toThrow("fixture audit failure");
    expect((await pool.query("SELECT id FROM campaign_safety_stops WHERE owner_id=$1", [f.owner])).rowCount).toBe(0);
    expect((await pool.query("SELECT id FROM jobs WHERE owner_id=$1 AND payload->>'action'='safety_stop'", [f.owner])).rowCount).toBe(0);
  } finally { await pool.query(`DROP TRIGGER ${name} ON audit_events; DROP FUNCTION ${name}();`); }
  expect(await new CampaignSafetyStops(pool).scheduleOwner(f.owner)).toBe(1);
});

it("restores normal controls after a confirmed safety stop only through a fresh budget admission", async () => {
  const f = await running(); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  await new CampaignSafetyStops(pool).scheduleOwner(f.owner);
  const pendingLaunch = { operationId: randomUUID(), executionId: f.executionId, campaignId: f.campaignId, kind: "launch", explanation: "Возврат показов после защитной проверки" };
  vi.stubEnv("AD_SPENDING_ENABLED", "true");
  await expect(f.worker.prepare(f.owner, pendingLaunch)).rejects.toThrow("защитную проверку");
  expect(await new CampaignSafetyWorker(pool, draftConfig, f.fetcher).run(await claim(f.owner))).toBe(true);
  const target = (await f.store.targets(f.owner, f.businessId))[0]!;
  expect(target.launchConfirmed).toBe(false); expect(target.canRequestLaunch).toBe(true);
  const launch = await f.worker.prepare(f.owner, pendingLaunch);
  expect((await f.worker.run(f.owner, launch.id)).state).toBe("verified");
  expect(f.mutations.map(m => m.method)).toEqual(["suspend", "resume"]);
  expect((await new CampaignSafetyStops(pool).history(f.owner, f.businessId))[0]!.resumed_at).toBeInstanceOf(Date);
});

it("the ordinary background loop schedules and completes safety work ahead of older regular jobs", async () => {
  const f = await running(); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  const regularId = randomUUID();
  await pool.query("INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload,run_after) VALUES($1,$2,'budget_review',$3,$4,clock_timestamp()-interval '1 hour')",
    [regularId, f.owner, "fixture-regular:" + regularId, JSON.stringify({ planId: f.planId })]);
  const controller = new AbortController(), deadline = setTimeout(() => controller.abort(), 15000);
  try {
    await runWorker(pool, draftConfig, f.fetcher, { signal: controller.signal, heartbeat: async () => undefined,
      log: message => { if (message === "Защитная проверка показов завершена.") controller.abort(); } });
  } finally { clearTimeout(deadline); }
  expect(f.mutations.map(m => m.method)).toEqual(["suspend"]);
  expect((await pool.query("SELECT state FROM jobs WHERE id=$1", [regularId])).rows[0].state).toBe("pending");
  expect((await pool.query("SELECT state FROM jobs WHERE owner_id=$1 AND payload->>'action'='safety_stop'", [f.owner])).rows[0].state).toBe("succeeded");
});

it("verifies live Metrika access and goals rather than trusting a stored connected flag", async () => {
  const { f, options, control } = await liveAnalytics();
  const healthy = new CampaignSafetyStops(pool, undefined, options);
  expect(await healthy.scheduleOwner(f.owner)).toBe(0);
  expect(await healthy.scheduleOwner(f.owner)).toBe(0); expect(control.reads).toBe(2);
  control.missingGoal = true;
  expect(await new CampaignSafetyStops(pool, undefined, options).scheduleOwner(f.owner)).toBe(1);
  expect((await pool.query("SELECT status FROM metrika_connections WHERE owner_id=$1", [f.owner])).rows[0].status).toBe("connected");
  control.denied = true; control.missingGoal = false;
  expect(await new CampaignSafetyStops(pool, undefined, options).scheduleOwner(f.owner)).toBe(0);
  expect((await pool.query("SELECT reason FROM campaign_safety_stops WHERE owner_id=$1", [f.owner])).rows[0].reason).toBe("analytics_unavailable");
  expect(await new CampaignSafetyWorker(pool, draftConfig, f.fetcher).run(await claim(f.owner))).toBe(true);
});

async function liveAnalytics() {
  const f = await running({ configureAnalytics: async ({ owner, businessId, metrikaConnectionId }) => {
    await pool.query("UPDATE metrika_connections SET tokens_envelope=$2 WHERE business_id=$1",
      [businessId, encryptToken(JSON.stringify({ accessToken: "fixture-safety-metrika-token" }), `${owner}:metrika:${businessId}:tokens:${metrikaConnectionId}`, draftConfig.encryptionKey)]);
    await pool.query("INSERT INTO analytics_operations(id,business_id,owner_id,kind,source_id,website,target_counter_id,request_input,request_payload,request_hash,state,claim_token,source_token_hash,may_have_applied,provider_id,reason) VALUES($1,$2,$3,'lead_goal',$4,'https://example.test',123,$5,'{}',$6,'verified',$7,$6,true,102,'verified')",
      [randomUUID(), businessId, owner, metrikaConnectionId, JSON.stringify({ eventName: `shturman_lead_${businessId.replaceAll("-", "")}` }), "0".repeat(64), randomUUID()]);
  } });
  const expected = (await pool.query("SELECT snapshot->'analytics' expected FROM campaign_financial_plans WHERE id=$1", [f.financial.id])).rows[0].expected as { goals: { provider_id: string; event_name: string | null }[] };
  const control = { denied: false, missingGoal: false, reads: 0 };
  const fetcher: typeof fetch = async (target, init) => {
    expect(init?.method ?? "GET").toBe("GET"); control.reads++;
    const path = new URL(String(target)).pathname;
    if (control.denied) return Response.json({ message: "fixture access revoked" }, { status: 403 });
    if (path.endsWith("/goals")) return Response.json({ goals: control.missingGoal ? [] : expected.goals.map(g => ({ id: Number(g.provider_id), name: "Fixture source goal", type: "action", status: "Active", conditions: [{ type: "exact", url: g.event_name }] })) });
    expect(path).toBe("/management/v1/counter/123");
    return Response.json({ counter: { id: 123, name: "Fixture counter", status: "Active", permission: "own", site: "https://example.test", time_zone_name: "Europe/Moscow", code: "fixture-counter-code" } });
  };
  const options = { metrika: { clientId: "fixture", clientSecret: "fixture", encryptionKey: draftConfig.encryptionKey }, fetcher };

  return { f, options, control };
}

it("automatically stops when complete cost reports remain unavailable after the launch grace period", async () => {
  const { f, options } = await liveAnalytics();
  expect(await new CampaignSafetyStops(pool, () => new Date(f.now.getTime() + 6 * 60000), options).scheduleOwner(f.owner)).toBe(1);
  expect((await pool.query("SELECT reason FROM campaign_safety_stops WHERE owner_id=$1", [f.owner])).rows[0].reason).toBe("report_stale");
  expect(await new CampaignSafetyWorker(pool, draftConfig, f.fetcher).run(await claim(f.owner))).toBe(true);
  expect(f.mutations.map(m => m.method)).toEqual(["suspend"]);
});

it("does not starve another owner when one safety requirement fails its audit transaction", async () => {
  const one = await running(), two = await running(); vi.stubEnv("AD_SPENDING_ENABLED", "false");
  const first = (await pool.query("SELECT e.owner_id FROM campaign_executions e JOIN campaign_execution_steps s ON s.execution_id=e.id WHERE e.owner_id=ANY($1::text[]) AND s.kind='create_campaign' ORDER BY s.id LIMIT 1", [[one.owner, two.owner]])).rows[0].owner_id as string;
  const other = first === one.owner ? two : one, name = "fixture_safety_" + randomUUID().replaceAll("-", "");
  await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.owner_id='${first}' AND NEW.kind='campaign_safety_stop_required' THEN RAISE EXCEPTION 'fixture first-owner failure'; END IF;
    RETURN NEW; END $$; CREATE TRIGGER ${name} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${name}();`);
  try {
    await expect(new CampaignSafetyStops(pool).schedule()).rejects.toThrow("fixture first-owner failure");
    expect((await pool.query("SELECT id FROM campaign_safety_stops WHERE owner_id=$1", [first])).rowCount).toBe(0);
    expect((await pool.query("SELECT id FROM jobs WHERE owner_id=$1 AND payload->>'action'='safety_stop'", [other.owner])).rowCount).toBe(1);
  } finally { await pool.query(`DROP TRIGGER ${name} ON audit_events; DROP FUNCTION ${name}();`); }
});
