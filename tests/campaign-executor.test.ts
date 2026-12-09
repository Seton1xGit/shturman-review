import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, it, expect } from "vitest";
import { migrate } from "../src/server/migrations";
import { encryptToken } from "../src/server/auth/token-crypto";
import { createBusiness, createBudget } from "../src/server/businesses/store";
import { saveDraft, approveDraft } from "../src/server/campaigns/drafts";
import { preparePublication } from "../src/server/campaigns/publications";
import { CampaignExecutionStore, type ExecutionCampaign } from "../src/server/campaigns/execution-store";
import { CampaignExecutor } from "../src/server/campaigns/execution";

let pool: Pool;
const owners: string[] = [];
const config = { clientId: "executor-fixture", clientSecret: "fixture-secret", encryptionKey: randomBytes(32).toString("base64") };
const campaign: ExecutionCampaign = { Name: "Проверочная кампания", StartDate: "2030-01-01", EndDate: "2030-01-07", TimeZone: "Europe/Moscow", UnifiedCampaign: { BiddingStrategy: { Search: { BiddingStrategyType: "WB_MAXIMUM_CLICKS", WbMaximumClicks: { CustomPeriodBudget: { SpendLimit: 2100000000, StartDate: "2030-01-01", EndDate: "2030-01-07", AutoContinue: "NO" } } }, Network: { BiddingStrategyType: "SERVING_OFF" } }, CounterIds: { Items: [123] }, AttributionModel: "AUTO", Settings: [{ Option: "ALTERNATIVE_TEXTS_ENABLED", Value: "NO" }] } };
type NativeCampaign = ExecutionCampaign & { Id: number; State: string; Type: string; Currency: string; Status: string; Statistics: { Clicks: number; Impressions: number } };
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test") || connectionString === process.env.DATABASE_URL) throw Error("Нужна отдельная тестовая база");
  pool = new Pool({ connectionString, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 60000);
afterAll(async () => { if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); } });
async function fixture(mode: "normal" | "lost_add" | "lost_before_add" | "rejected" | "wrong_account" | "wrong_budget" | "has_ads" | "stop_delayed" | "changed_grant" | "empty_ads_object" | "stop_rejected" = "normal", startDate = "2030-01-01") {
  const owner = randomUUID(), businessId = randomUUID(), planId = randomUUID(), draftId = randomUUID(), connectionId = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Executor fixture\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await createBusiness(pool, owner, { id: businessId, name: "Тестовый салон", services: "Маникюр и уход", city: "Екатеринбург", website: "https://example.test", offer: "Уход за руками по записи" });
  await createBudget(pool, owner, businessId, { id: planId, amountRubles: "5000", startsOn: "2030-01-01", endsOn: "2030-01-07" });
  await saveDraft(pool, owner, { id: draftId, planId, expectedRevision: 0, operationId: randomUUID(), copy: { titles: ["Маникюр и уход"], texts: ["Запись на сайте."], href: "https://example.test" } });
  await approveDraft(pool, owner, { id: draftId, expectedRevision: 1, operationId: randomUUID() });
  const envelope = encryptToken(JSON.stringify({ accessToken: "executor-fixture-token" }), `${owner}:direct:tokens:${connectionId}`, config.encryptionKey);
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','fixture-executor','RUB','CLIENT','connected',$3,now())", [owner, connectionId, envelope]);
  await pool.query("INSERT INTO business_direct_regions(business_id,owner_id,revision,connection_version,regions) SELECT $1,$2,1,publication_version,$3 FROM direct_connections WHERE owner_id=$2", [businessId, owner, JSON.stringify([{ id: 54, name: "Екатеринбург", parents: [] }])]);
  const publication = await preparePublication(pool, owner, { draftId, expectedRevision: 2, connectionId, operationId: randomUUID() });
  const c = structuredClone(campaign); c.StartDate = startDate;
  if (c.UnifiedCampaign.BiddingStrategy.Search.BiddingStrategyType === "WB_MAXIMUM_CLICKS") c.UnifiedCampaign.BiddingStrategy.Search.WbMaximumClicks.CustomPeriodBudget.StartDate = startDate;
  const journal = new CampaignExecutionStore(pool), execution = await journal.prepare(owner, { publicationId: publication.id, operationId: randomUUID(), campaigns: [{ channel: "search", request: { Campaigns: [c] } }] });
  const claim = await journal.claim(owner, execution.id);
  const calls: { service: string; method: string }[] = [], rows: NativeCampaign[] = [];
  const fetcher: typeof fetch = async (url, options) => {
    const service = new URL(String(url)).pathname.split("/").at(-1)!;
    const body = JSON.parse(String(options?.body)); calls.push({ service, method: body.method });
    if (service === "clients" && body.method === "get") {
      if (mode === "changed_grant") await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [owner]);
      return Response.json({ result: { Clients: [{ ClientId: mode === "wrong_account" ? 999 : 123, Login: "fixture-executor", Currency: "RUB", Type: "CLIENT", Archived: "NO" }] } });
    }
    if (service === "campaigns" && body.method === "add") {
      if (mode === "rejected") return Response.json({ result: { AddResults: [{ Errors: [{ Code: 8800, Message: "fixture rejection" }] }] } });
      if (mode === "lost_before_add") throw Error("fixture lost response");
      const requested = body.params.Campaigns[0] as ExecutionCampaign;
      const native = { ...structuredClone(requested), Id: 101, State: "OFF", Type: "UNIFIED_CAMPAIGN", Currency: "RUB", Status: "DRAFT", Statistics: { Clicks: 0, Impressions: 0 }, UnifiedCampaign: { ...structuredClone(requested.UnifiedCampaign), PackageBiddingStrategy: null } };
      if (mode === "wrong_budget" && native.UnifiedCampaign.BiddingStrategy.Search.BiddingStrategyType === "WB_MAXIMUM_CLICKS") native.UnifiedCampaign.BiddingStrategy.Search.WbMaximumClicks.CustomPeriodBudget.SpendLimit++;
      rows.push(native);
      if (mode === "lost_add") throw Error("fixture response lost after apply");
      return Response.json({ result: { AddResults: [{ Id: 101 }] } });
    }
    if (service === "campaigns" && body.method === "get") return Response.json({ result: { Campaigns: rows.filter(row => !body.params.SelectionCriteria.Ids || body.params.SelectionCriteria.Ids.includes(row.Id)) } });
    if (service === "campaigns" && body.method === "suspend") {
      if (mode === "stop_rejected") return Response.json({ result: { SuspendResults: [{ Errors: [{ Code: 8300, Message: "Неверный статус у объекта" }] }] } });
      if (mode !== "stop_delayed") rows[0]!.State = "SUSPENDED";
      return Response.json({ result: { SuspendResults: [{ Id: 101 }] } });
    }
    if (service === "ads" && body.method === "get") return Response.json({ result: mode === "empty_ads_object" ? {} : { Ads: mode === "has_ads" ? [{ Id: 777, CampaignId: 101 }] : [] } });
    throw Error("Unexpected provider operation");
  };
  const executor = new CampaignExecutor(pool, config, fetcher);
  return { owner, journal, execution, token: claim.leaseToken, calls, rows, executor, createId: execution.steps[0]!.id, stopId: execution.steps[1]!.id };
}

describe("Исполнитель пустых кампаний", () => {
  it("создаёт, сверяет и останавливает пустую кампанию один раз", async () => {
    const f = await fixture(); expect((await f.executor.step(f.owner, f.execution.id, f.createId, f.token)).steps[0]!.state).toBe("verified");
    expect((await f.executor.step(f.owner, f.execution.id, f.stopId, f.token)).steps[1]!.state).toBe("verified");
    const count = f.calls.length;
    await f.executor.step(f.owner, f.execution.id, f.createId, f.token); await f.executor.step(f.owner, f.execution.id, f.stopId, f.token);
    expect(f.calls).toHaveLength(count); expect(f.calls.filter(call => call.method === "add")).toHaveLength(1); expect(f.calls.filter(call => call.method === "suspend")).toHaveLength(1);
    expect(f.calls.every(call => ["get", "add", "suspend"].includes(call.method))).toBe(true); expect(f.calls.filter(call => call.method === "add").every(call => call.service === "campaigns")).toBe(true);
  });
  it("поддерживает пустой объект Ads.get, подтверждённый настоящим кабинетом", async () => {
    const f = await fixture("empty_ads_object");
    expect((await f.executor.step(f.owner, f.execution.id, f.createId, f.token)).steps[0]!.state).toBe("verified");
    expect((await f.executor.step(f.owner, f.execution.id, f.stopId, f.token)).steps[1]!.state).toBe("verified");
  });
  it("потерянный ответ после создания восстанавливается чтением без второго add", async () => {
    const f = await fixture("lost_add"); expect((await f.executor.step(f.owner, f.execution.id, f.createId, f.token)).steps[0]).toMatchObject({ state: "verified", providerId: 101 });
    expect(f.calls.filter(call => call.method === "add")).toHaveLength(1); expect(f.rows).toHaveLength(1);
  });
  it("отсутствие найденной кампании не разрешает повторное создание", async () => {
    const f = await fixture("lost_before_add");
    expect((await f.executor.step(f.owner, f.execution.id, f.createId, f.token)).steps[0]!.state).toBe("unknown");
    expect((await f.executor.step(f.owner, f.execution.id, f.createId, f.token)).steps[0]!.state).toBe("unknown");
    expect(f.calls.filter(call => call.method === "add")).toHaveLength(1);
  });
  it("явный отказ не повторяется", async () => {
    const f = await fixture("rejected"); expect((await f.executor.step(f.owner, f.execution.id, f.createId, f.token)).steps[0]!.state).toBe("rejected");
    await f.executor.step(f.owner, f.execution.id, f.createId, f.token); expect(f.calls.filter(call => call.method === "add")).toHaveLength(1);
  });
  it("не отправляет создание в неверный кабинет", async () => {
    const f = await fixture("wrong_account"); await expect(f.executor.step(f.owner, f.execution.id, f.createId, f.token)).rejects.toMatchObject({ status: 409 }); expect(f.calls.filter(call => call.method === "add")).toHaveLength(0);
  });
  it("смена подключения во время проверки не пропускает отправку", async () => {
    const f = await fixture("changed_grant"); await expect(f.executor.step(f.owner, f.execution.id, f.createId, f.token)).rejects.toMatchObject({ status: 409 }); expect(f.calls.filter(call => call.method === "add")).toHaveLength(0);
  });
  it("изменённый бюджет не подтверждается", async () => {
    const f = await fixture("wrong_budget"); await expect(f.executor.step(f.owner, f.execution.id, f.createId, f.token)).rejects.toThrow(); expect((await f.journal.read(f.owner, f.execution.id)).steps[0]!.state).toBe("applied");
  });
  it("наличие объявления не подтверждает пустую кампанию", async () => {
    const f = await fixture("has_ads"); expect((await f.executor.step(f.owner, f.execution.id, f.createId, f.token)).steps[0]!.state).toBe("applied");
    await expect(f.executor.step(f.owner, f.execution.id, f.stopId, f.token)).rejects.toMatchObject({ status: 409 }); expect(f.calls.filter(call => call.method === "suspend")).toHaveLength(0);
  });
  it("ответ suspend без состояния SUSPENDED не считается завершением", async () => {
    const f = await fixture("stop_delayed"); await f.executor.step(f.owner, f.execution.id, f.createId, f.token);
    expect((await f.executor.step(f.owner, f.execution.id, f.stopId, f.token)).steps[1]!.state).toBe("applied");
    f.rows[0]!.State = "SUSPENDED";
    expect((await f.executor.step(f.owner, f.execution.id, f.stopId, f.token)).steps[1]!.state).toBe("verified"); expect(f.calls.filter(call => call.method === "suspend")).toHaveLength(1);
  });
  it("настоящий отказ 8300 не превращает черновик в подтверждённую остановку", async () => {
    const f = await fixture("stop_rejected"); await f.executor.step(f.owner, f.execution.id, f.createId, f.token);
    expect((await f.executor.step(f.owner, f.execution.id, f.stopId, f.token)).steps[1]!.state).toBe("rejected");
    const count = f.calls.length; await f.executor.step(f.owner, f.execution.id, f.stopId, f.token);
    expect(f.calls).toHaveLength(count); expect(f.rows[0]!.State).toBe("OFF"); expect(f.calls.filter(call => call.method === "suspend")).toHaveLength(1);
  });
  it("прошедшая дата не переносится автоматически", async () => {
    const f = await fixture("normal", "2020-01-01"); await expect(f.executor.step(f.owner, f.execution.id, f.createId, f.token)).rejects.toMatchObject({ status: 409 }); expect(f.calls.filter(call => call.method === "add")).toHaveLength(0);
  });
  it("два одновременных исполнителя не создают копию", async () => {
    const f = await fixture(); const results = await Promise.allSettled([f.executor.step(f.owner, f.execution.id, f.createId, f.token), f.executor.step(f.owner, f.execution.id, f.createId, f.token)]);
    expect(results.filter(result => result.status === "fulfilled").length).toBeGreaterThanOrEqual(1); expect(f.calls.filter(call => call.method === "add")).toHaveLength(1);
  });
});
