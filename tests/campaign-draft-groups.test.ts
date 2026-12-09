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
const config = { clientId: "draft-group-fixture", clientSecret: "fixture-secret", encryptionKey: randomBytes(32).toString("base64") };
const campaign: ExecutionCampaign = { Name: "Проверочная кампания", StartDate: "2030-01-01", EndDate: "2030-01-07", TimeZone: "Europe/Moscow", UnifiedCampaign: { BiddingStrategy: { Search: { BiddingStrategyType: "WB_MAXIMUM_CLICKS", WbMaximumClicks: { CustomPeriodBudget: { SpendLimit: 2100000000, StartDate: "2030-01-01", EndDate: "2030-01-07", AutoContinue: "NO" } } }, Network: { BiddingStrategyType: "SERVING_OFF" } }, CounterIds: { Items: [123] }, AttributionModel: "AUTO", Settings: [{ Option: "ALTERNATIVE_TEXTS_ENABLED", Value: "NO" }] } };
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test") || connectionString === process.env.DATABASE_URL) throw Error("Нужна отдельная тестовая база");
  pool = new Pool({ connectionString, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
});
afterAll(async () => { if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); } });

async function fixture(prepare = true, rejectionCode = 8300) {
  const owner = randomUUID(), businessId = randomUUID(), planId = randomUUID(), draftId = randomUUID(), connectionId = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Group fixture\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await createBusiness(pool, owner, { id: businessId, name: "Тестовый салон", services: "Маникюр и уход", city: "Екатеринбург", website: "https://example.test", offer: "Уход за руками по записи" });
  await createBudget(pool, owner, businessId, { id: planId, amountRubles: "5000", startsOn: "2030-01-01", endsOn: "2030-01-07" });
  await saveDraft(pool, owner, { id: draftId, planId, expectedRevision: 0, operationId: randomUUID(), copy: { titles: ["Маникюр и уход"], texts: ["Запись на сайте."], href: "https://example.test" } });
  await approveDraft(pool, owner, { id: draftId, expectedRevision: 1, operationId: randomUUID() });
  const envelope = encryptToken(JSON.stringify({ accessToken: "group-fixture-token" }), `${owner}:direct:tokens:${connectionId}`, config.encryptionKey);
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','fixture-groups','RUB','CLIENT','connected',$3,now())", [owner, connectionId, envelope]);
  await pool.query("INSERT INTO business_direct_regions(business_id,owner_id,revision,connection_version,regions) SELECT $1,$2,1,publication_version,$3 FROM direct_connections WHERE owner_id=$2", [businessId, owner, JSON.stringify([{ id: 54, name: "Екатеринбург", parents: [] }])]);
  const publication = await preparePublication(pool, owner, { draftId, expectedRevision: 2, connectionId, operationId: randomUUID() });
  const journal = new CampaignExecutionStore(pool), run = await journal.prepare(owner, { publicationId: publication.id, operationId: randomUUID(), campaigns: [{ channel: "search", request: { Campaigns: [campaign] } }] });
  const token = (await journal.claim(owner, run.id)).leaseToken, createId = run.steps[0]!.id, stopId = run.steps[1]!.id;
  const creation = await journal.dispatch(owner, run.id, createId, token);
  await journal.observe(owner, run.id, createId, creation.dispatchId, { status: "applied", id: 101 });
  await journal.settle(owner, run.id, createId, token);
  await journal.verify(owner, run.id, createId, token, { id: 101, state: "OFF", matchesRequest: true });
  const stop = await journal.dispatch(owner, run.id, stopId, token);
  await journal.observe(owner, run.id, stopId, stop.dispatchId, { status: "rejected", codes: [rejectionCode] });
  await journal.settle(owner, run.id, stopId, token);
  const expected = (await journal.work(owner, run.id, createId, token)).expected;
  const native = { ...structuredClone(expected), Id: 101, State: "OFF", Type: "UNIFIED_CAMPAIGN", Currency: "RUB", Status: "DRAFT", Statistics: { Clicks: 0, Impressions: 0 }, UnifiedCampaign: { ...structuredClone(expected.UnifiedCampaign), PackageBiddingStrategy: null } };
  const groups: Record<string, unknown>[] = [], calls: { service: string; method: string }[] = [];
  const control = { mode: "normal", ads: false, wrongAccount: false, disconnectDuringRead: false };
  const fetcher: typeof fetch = async (url, options) => {
    const service = new URL(String(url)).pathname.split("/").at(-1)!, body = JSON.parse(String(options?.body)); calls.push({ service, method: body.method });
    if (service === "clients" && body.method === "get") return Response.json({ result: { Clients: [{ ClientId: control.wrongAccount ? 999 : 123, Login: "fixture-groups", Currency: "RUB", Type: "CLIENT", Archived: "NO" }] } });
    if (service === "campaigns" && body.method === "get") return Response.json({ result: { Campaigns: [native] } });
    if (service === "ads" && body.method === "get") return Response.json({ result: control.ads ? { Ads: [{ Id: 777, CampaignId: 101 }] } : {} });
    if (service === "dictionaries" && body.method === "getGeoRegions") return Response.json({ result: { GeoRegions: [{ GeoRegionId: 54, GeoRegionName: "Екатеринбург", ParentGeoRegionNames: { Items: [] } }] } });
    if (service === "adgroups" && body.method === "get") {
      if (control.disconnectDuringRead) await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [owner]);
      return Response.json({ result: groups.length ? { AdGroups: groups } : {} });
    }
    if (service === "adgroups" && body.method === "add") {
      if (control.mode === "rejected") return Response.json({ result: { AddResults: [{ Errors: [{ Code: 8800, Message: "fixture rejection" }] }] } });
      if (control.mode === "lost_before") throw Error("fixture unavailable");
      groups.push({ ...structuredClone(body.params.AdGroups[0]), Id: 201, Type: "UNIFIED_AD_GROUP", Status: control.mode === "accepted" ? "ACCEPTED" : "DRAFT", RestrictedRegionIds: null, NegativeKeywords: null, NegativeKeywordSharedSetIds: null, TrackingParams: null });
      if (control.mode === "wrong_regions") groups[0]!.RegionIds = [55];
      if (control.mode === "parent_changed") native.State = "ON";
      if (control.mode === "lost_after") throw Error("fixture response lost after apply");
      return Response.json({ result: { AddResults: [{ Id: 201 }] } });
    }
    throw Error("Forbidden provider operation");
  };
  const executor = new CampaignExecutor(pool, config, fetcher);
  const prepared = prepare ? await journal.prepareDraftGroup(owner, run.id, "search", token) : null;
  return { owner, businessId, journal, run, token, createId, stopId, createDispatchId: creation.dispatchId, native, groups, calls, control, executor, groupId: prepared?.steps.find(step => step.kind === "create_draft_group")?.id ?? "" };
}

describe("Создание группы в подтверждённом пустом черновике", () => {
  it("сохраняет точные регионы, подтверждает одну группу и не меняет отказ остановки", async () => {
    const f = await fixture(); const work = await f.journal.work(f.owner, f.run.id, f.groupId, f.token);
    expect(work.group?.RegionIds).toEqual([54]); expect(work.group?.CampaignId).toBe(101);
    const result = await f.executor.step(f.owner, f.run.id, f.groupId, f.token);
    expect(result.steps.find(step => step.id === f.groupId)).toMatchObject({ state: "verified", providerId: 201 });
    expect(result.steps.find(step => step.id === f.stopId)?.state).toBe("rejected"); expect(result.canSpend).toBe(false);
    expect(f.calls.filter(call => call.method !== "get" && call.method !== "getGeoRegions")).toEqual([{ service: "adgroups", method: "add" }]);
    const count = f.calls.length; await f.executor.step(f.owner, f.run.id, f.groupId, f.token); expect(f.calls).toHaveLength(count);
  });
  it("повтор подготовки не создаёт новый шаг или новое имя", async () => {
    const f = await fixture(); const again = await f.journal.prepareDraftGroup(f.owner, f.run.id, "search", f.token);
    expect(again.steps.filter(step => step.kind === "create_draft_group").map(step => step.id)).toEqual([f.groupId]);
  });
  it("потерянный ответ после add восстанавливается чтением без копии", async () => {
    const f = await fixture(); f.control.mode = "lost_after";
    const result = await f.executor.step(f.owner, f.run.id, f.groupId, f.token);
    expect(result.steps.find(step => step.id === f.groupId)?.state).toBe("verified"); expect(f.groups).toHaveLength(1);
    expect(f.calls.filter(call => call.method === "add")).toHaveLength(1);
  });
  it("не найденный результат не разрешает повторный add", async () => {
    const f = await fixture(); f.control.mode = "lost_before";
    await f.executor.step(f.owner, f.run.id, f.groupId, f.token);
    const result = await f.executor.step(f.owner, f.run.id, f.groupId, f.token);
    expect(result.steps.find(step => step.id === f.groupId)?.state).toBe("unknown"); expect(f.calls.filter(call => call.method === "add")).toHaveLength(1);
  });
  it("явный отказ не повторяется", async () => {
    const f = await fixture(); f.control.mode = "rejected";
    await f.executor.step(f.owner, f.run.id, f.groupId, f.token); const count = f.calls.length;
    const result = await f.executor.step(f.owner, f.run.id, f.groupId, f.token);
    expect(result.steps.find(step => step.id === f.groupId)?.state).toBe("rejected"); expect(f.calls).toHaveLength(count);
  });
  it.each(["ON", "SUSPENDED", "ARCHIVED"])("не создаёт группу при состоянии родителя %s", async state => {
    const f = await fixture(); f.native.State = state;
    await expect(f.executor.step(f.owner, f.run.id, f.groupId, f.token)).rejects.toThrow(); expect(f.calls.some(call => call.method === "add")).toBe(false);
  });
  it("не принимает прошедшую модерацию кампанию за новый черновик", async () => {
    const f = await fixture(); f.native.Status = "ACCEPTED";
    await expect(f.executor.step(f.owner, f.run.id, f.groupId, f.token)).rejects.toThrow(); expect(f.groups).toHaveLength(0);
  });
  it("не добавляет группу при наличии объявлений", async () => {
    const f = await fixture(); f.control.ads = true;
    await expect(f.executor.step(f.owner, f.run.id, f.groupId, f.token)).rejects.toThrow(); expect(f.groups).toHaveLength(0);
  });
  it("не добавляет группу поверх уже существующей", async () => {
    const f = await fixture(); f.groups.push({ Id: 999 });
    await expect(f.executor.step(f.owner, f.run.id, f.groupId, f.token)).rejects.toThrow(); expect(f.calls.some(call => call.method === "add")).toBe(false);
  });
  it("изменённые исходные данные запрещают отправку", async () => {
    const f = await fixture(); await pool.query("UPDATE businesses SET offer='Другое предложение' WHERE id=$1", [f.businessId]);
    await expect(f.executor.step(f.owner, f.run.id, f.groupId, f.token)).rejects.toThrow(); expect(f.groups).toHaveLength(0);
  });
  it("отмена отменяет неотправленную группу", async () => {
    const f = await fixture(); await f.journal.cancel(f.owner, f.run.id);
    const result = await f.executor.step(f.owner, f.run.id, f.groupId, f.token);
    expect(result.steps.find(step => step.id === f.groupId)?.state).toBe("cancelled"); expect(f.calls).toHaveLength(0);
  });
  it("чужой владелец не получает разрешение на создание", async () => {
    const f = await fixture(); await expect(f.journal.prepareDraftGroup(randomUUID(), f.run.id, "search", f.token)).rejects.toThrow(); expect(f.calls).toHaveLength(0);
  });
  it("чужой кабинет не получает add", async () => {
    const f = await fixture(); f.control.wrongAccount = true;
    await expect(f.executor.step(f.owner, f.run.id, f.groupId, f.token)).rejects.toThrow(); expect(f.groups).toHaveLength(0);
  });
  it("отзыв подключения во время чтения запрещает отправку", async () => {
    const f = await fixture(); f.control.disconnectDuringRead = true;
    await expect(f.executor.step(f.owner, f.run.id, f.groupId, f.token)).rejects.toThrow(); expect(f.groups).toHaveLength(0);
  });
  it("после истечения владения старый процесс не отправляет add", async () => {
    const f = await fixture(); await pool.query("UPDATE campaign_executions SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [f.run.id]);
    await expect(f.executor.step(f.owner, f.run.id, f.groupId, f.token)).rejects.toThrow(); expect(f.calls).toHaveLength(0);
    const token = (await f.journal.claim(f.owner, f.run.id)).leaseToken;
    expect((await f.executor.step(f.owner, f.run.id, f.groupId, token)).steps.find(step => step.id === f.groupId)?.state).toBe("verified");
  });
  it("одновременные процессы создают только одну группу", async () => {
    const f = await fixture(); await Promise.allSettled([f.executor.step(f.owner, f.run.id, f.groupId, f.token), f.executor.step(f.owner, f.run.id, f.groupId, f.token)]);
    expect(f.calls.filter(call => call.method === "add")).toHaveLength(1); expect(f.groups).toHaveLength(1);
  });
  it.each(["wrong_regions", "accepted"])("не подтверждает отличающуюся группу: %s", async mode => {
    const f = await fixture(); f.control.mode = mode;
    await expect(f.executor.step(f.owner, f.run.id, f.groupId, f.token)).rejects.toThrow();
    await expect(f.executor.step(f.owner, f.run.id, f.groupId, f.token)).rejects.toThrow();
    expect((await f.journal.read(f.owner, f.run.id)).steps.find(step => step.id === f.groupId)?.state).toBe("applied"); expect(f.calls.filter(call => call.method === "add")).toHaveLength(1);
  });
  it("изменение родителя после add оставляет результат неподтверждённым", async () => {
    const f = await fixture(); f.control.mode = "parent_changed";
    expect((await f.executor.step(f.owner, f.run.id, f.groupId, f.token)).steps.find(step => step.id === f.groupId)?.state).toBe("applied");
  });
  it("позднее наблюдение родителя запрещает подготовку группы", async () => {
    const f = await fixture(false); await f.journal.observe(f.owner, f.run.id, f.createId, f.createDispatchId, { status: "unknown" });
    await expect(f.journal.prepareDraftGroup(f.owner, f.run.id, "search", f.token)).rejects.toThrow();
  });
  it("отказ другого вида не открывает отдельный режим черновика", async () => {
    const f = await fixture(false, 8800); await expect(f.journal.prepareDraftGroup(f.owner, f.run.id, "search", f.token)).rejects.toThrow();
  });
  it("подтверждение группы не подменяет подтверждение остановки", async () => {
    const f = await fixture(); const permit = await f.journal.dispatch(f.owner, f.run.id, f.groupId, f.token);
    await f.journal.observe(f.owner, f.run.id, f.groupId, permit.dispatchId, { status: "applied", id: 201 });
    await f.journal.settle(f.owner, f.run.id, f.groupId, f.token);
    await expect(f.journal.verify(f.owner, f.run.id, f.groupId, f.token, { id: 201, matchesRequest: true, state: "SUSPENDED" })).rejects.toThrow();
    await expect(f.journal.verify(f.owner, f.run.id, f.groupId, f.token, { id: 201, matchesRequest: true, status: "DRAFT", campaignId: 102 })).rejects.toThrow();
  });
  it("сохранённые параметры группы нельзя переписать", async () => {
    const f = await fixture(); await expect(pool.query("UPDATE campaign_execution_steps SET params='{}'::jsonb WHERE id=$1", [f.groupId])).rejects.toThrow();
  });
});
