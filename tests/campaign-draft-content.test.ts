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
const config = { clientId: "draft-content-fixture", clientSecret: "fixture-secret", encryptionKey: randomBytes(32).toString("base64") };
const campaign: ExecutionCampaign = { Name: "Проверочная кампания", StartDate: "2030-01-01", EndDate: "2030-01-07", TimeZone: "Europe/Moscow", UnifiedCampaign: { BiddingStrategy: { Search: { BiddingStrategyType: "WB_MAXIMUM_CLICKS", WbMaximumClicks: { CustomPeriodBudget: { SpendLimit: 2100000000, StartDate: "2030-01-01", EndDate: "2030-01-07", AutoContinue: "NO" } } }, Network: { BiddingStrategyType: "SERVING_OFF" } }, CounterIds: { Items: [123] }, AttributionModel: "AUTO", Settings: [{ Option: "ALTERNATIVE_TEXTS_ENABLED", Value: "NO" }] } };
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test") || connectionString === process.env.DATABASE_URL) throw Error("Нужна отдельная тестовая база");
  pool = new Pool({ connectionString, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
});
afterAll(async () => { if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); } });

async function fixture(prepare = true) {
  const owner = randomUUID(), businessId = randomUUID(), planId = randomUUID(), draftId = randomUUID(), connectionId = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Content fixture\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await createBusiness(pool, owner, { id: businessId, name: "Техническая проверка", services: "Проверка черновика", city: "Екатеринбург", website: "https://example.test", offer: "Показы не запускаются" });
  await createBudget(pool, owner, businessId, { id: planId, amountRubles: "5000", startsOn: "2030-01-01", endsOn: "2030-01-07" });
  await saveDraft(pool, owner, { id: draftId, planId, expectedRevision: 0, operationId: randomUUID(), copy: { titles: ["Техническая проверка"], texts: ["Показы не запускаются."], href: "https://example.test" } });
  await approveDraft(pool, owner, { id: draftId, expectedRevision: 1, operationId: randomUUID() });
  const envelope = encryptToken(JSON.stringify({ accessToken: "content-fixture-token" }), `${owner}:direct:tokens:${connectionId}`, config.encryptionKey);
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','fixture-content','RUB','CLIENT','connected',$3,now())", [owner, connectionId, envelope]);
  await pool.query("INSERT INTO business_direct_regions(business_id,owner_id,revision,connection_version,regions) SELECT $1,$2,1,publication_version,$3 FROM direct_connections WHERE owner_id=$2", [businessId, owner, JSON.stringify([{ id: 54, name: "Екатеринбург", parents: [] }])]);
  const publication = await preparePublication(pool, owner, { draftId, expectedRevision: 2, connectionId, operationId: randomUUID() });
  const journal = new CampaignExecutionStore(pool), run = await journal.prepare(owner, { publicationId: publication.id, operationId: randomUUID(), campaigns: [{ channel: "search", request: { Campaigns: [campaign] } }] });
  const token = (await journal.claim(owner, run.id)).leaseToken;
  const creation = await journal.dispatch(owner, run.id, run.steps[0]!.id, token);
  await journal.observe(owner, run.id, run.steps[0]!.id, creation.dispatchId, { status: "applied", id: 101 }); await journal.settle(owner, run.id, run.steps[0]!.id, token);
  await journal.verify(owner, run.id, run.steps[0]!.id, token, { id: 101, state: "OFF", matchesRequest: true });
  const stop = await journal.dispatch(owner, run.id, run.steps[1]!.id, token);
  await journal.observe(owner, run.id, run.steps[1]!.id, stop.dispatchId, { status: "rejected", codes: [8300] }); await journal.settle(owner, run.id, run.steps[1]!.id, token);
  const groupRun = await journal.prepareDraftGroup(owner, run.id, "search", token), groupId = groupRun.steps.find(step => step.kind === "create_draft_group")!.id;
  const groupPermit = await journal.dispatch(owner, run.id, groupId, token);
  await journal.observe(owner, run.id, groupId, groupPermit.dispatchId, { status: "applied", id: 201 }); await journal.settle(owner, run.id, groupId, token);
  await journal.verify(owner, run.id, groupId, token, { id: 201, status: "DRAFT", campaignId: 101, matchesRequest: true });
  const work = await journal.work(owner, run.id, groupId, token);
  const native = { ...structuredClone(work.expected), Id: 101, State: "OFF", Type: "UNIFIED_CAMPAIGN", Currency: "RUB", Status: "DRAFT", Statistics: { Clicks: 0, Impressions: 0 }, UnifiedCampaign: { ...structuredClone(work.expected.UnifiedCampaign), PackageBiddingStrategy: null } };
  const group = { ...structuredClone(work.group!), Id: 201, Type: "UNIFIED_AD_GROUP", Status: "DRAFT", RestrictedRegionIds: null, NegativeKeywords: null, NegativeKeywordSharedSetIds: null, TrackingParams: null };
  const keyword = { Id: 301, Keyword: "---autotargeting", CampaignId: 101, AdGroupId: 201, State: "ON", Status: "ACCEPTED", AutotargetingSettings: {
    Categories: { Exact: "YES", Narrow: "NO", Alternative: "NO", Accessory: "NO", Broader: "NO" }, BrandOptions: { WithoutBrands: "YES", WithAdvertiserBrand: "NO", WithCompetitorsBrand: "NO" },
  } };
  const ads: Record<string, unknown>[] = [], calls: { service: string; method: string }[] = [];
  const control = { keywordMode: "normal", adMode: "normal", wrongAccount: false, disconnectDuringRead: false, missingKeyword: false };
  const fetcher: typeof fetch = async (url, options) => {
    const service = new URL(String(url)).pathname.split("/").at(-1)!, body = JSON.parse(String(options?.body)); calls.push({ service, method: body.method });
    if (service === "clients" && body.method === "get") return Response.json({ result: { Clients: [{ ClientId: control.wrongAccount ? 999 : 123, Login: "fixture-content", Currency: "RUB", Type: "CLIENT", Archived: "NO" }] } });
    if (service === "campaigns" && body.method === "get") return Response.json({ result: { Campaigns: [native] } });
    if (service === "adgroups" && body.method === "get") return Response.json({ result: { AdGroups: [group] } });
    if (service === "ads" && body.method === "get") return Response.json({ result: ads.length ? { Ads: ads } : {} });
    if (service === "keywords" && body.method === "get") {
      if (body.params.FieldNames.includes("AutotargetingSettings")) throw Error("Invalid native field selector");
      if (control.disconnectDuringRead) await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [owner]);
      return Response.json({ result: { Keywords: control.missingKeyword ? [] : [keyword] } });
    }
    if (service === "keywords" && body.method === "update") {
      if (control.keywordMode === "rejected") return Response.json({ result: { UpdateResults: [{ Errors: [{ Code: 8800, Message: "fixture rejection" }] }] } });
      if (control.keywordMode === "lost_before") throw Error("fixture unavailable");
      keyword.AutotargetingSettings = structuredClone(body.params.Keywords[0].AutotargetingSettings);
      if (control.keywordMode === "partial") keyword.AutotargetingSettings.Categories.Broader = "NO";
      if (control.keywordMode === "lost_after") throw Error("fixture lost response");
      return Response.json({ result: { UpdateResults: [{ Id: control.keywordMode === "wrong_id" ? 999 : 301 }] } });
    }
    if (service === "ads" && body.method === "add") {
      if (control.adMode === "rejected") return Response.json({ result: { AddResults: [{ Errors: [{ Code: 8800, Message: "fixture rejection" }] }] } });
      if (control.adMode === "lost_before") throw Error("fixture unavailable");
      const material = body.params.Ads[0].ResponsiveAd;
      ads.push({ Id: control.adMode === "large_id" ? "1927321241775545764" : 401, CampaignId: 101, AdGroupId: 201, Type: "RESPONSIVE_AD", Status: control.adMode === "accepted" ? "ACCEPTED" : "DRAFT", State: "OFF", ResponsiveAd: {
        Titles: material.Titles.map((Title: string) => ({ Title })), Texts: material.Texts.map((Text: string) => ({ Text: control.adMode === "wrong_text" ? "Другой текст" : Text })), Href: material.Href,
        DisplayUrlPath: null, SitelinkSetId: null, AdImages: null, VideoExtensions: null, PriceExtension: null, BusinessId: null, AdExtensions: [],
      } });
      if (control.adMode === "targeting_changed") keyword.AutotargetingSettings.Categories.Broader = "NO";
      if (control.adMode === "parent_changed") native.State = "ON";
      if (control.adMode === "lost_after") throw Error("fixture lost response");
      return Response.json({ result: { AddResults: [{ Id: control.adMode === "wrong_id" ? 402 : control.adMode === "large_id" ? "1927321241775545764" : 401 }] } });
    }
    throw Error("Forbidden provider operation");
  };
  const executor = new CampaignExecutor(pool, config, fetcher), prepared = prepare ? await executor.prepareDraftContent(owner, run.id, "search", token) : null;
  return { owner, businessId, draftId, journal, run, token, native, group, keyword, ads, calls, control, executor,
    targetingId: prepared?.steps.find(step => step.kind === "configure_autotargeting")?.id ?? "", adId: prepared?.steps.find(step => step.kind === "create_draft_ad")?.id ?? "" };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function configure(f: Fixture) { return f.executor.step(f.owner, f.run.id, f.targetingId, f.token); }
async function createAd(f: Fixture) { return f.executor.step(f.owner, f.run.id, f.adId, f.token); }
function mutations(f: Fixture) { return f.calls.filter(call => !["get", "getGeoRegions"].includes(call.method)); }

describe("Сохраняемая настройка аудитории и новый черновик", () => {
  it("настраивает известное условие, создаёт один точный черновик и повторяет без запросов", async () => {
    const f = await fixture(); await configure(f); const result = await createAd(f);
    expect(result.steps.find(step => step.id === f.targetingId)).toMatchObject({ state: "verified", providerId: 301 });
    expect(result.steps.find(step => step.id === f.adId)).toMatchObject({ state: "verified", providerId: 401 });
    expect(result.steps.find(step => step.kind === "suspend_campaign")?.state).toBe("rejected"); expect(result.canSpend).toBe(false);
    expect(f.keyword.AutotargetingSettings.Categories.Broader).toBe("YES"); expect(f.keyword.State).toBe("ON");
    expect(mutations(f)).toEqual([{ service: "keywords", method: "update" }, { service: "ads", method: "add" }]);
    const count = f.calls.length; await configure(f); await createAd(f); await f.executor.prepareDraftContent(f.owner, f.run.id, "search", f.token); expect(f.calls).toHaveLength(count);
  });
  it("сохраняет и возвращает 64-битный номер объявления без округления", async () => {
    const f = await fixture(); await configure(f); f.control.adMode = "large_id";
    const result = await createAd(f);
    expect(result.steps.find(step => step.id === f.adId)).toMatchObject({ state: "verified", providerId: "1927321241775545764" });
    expect((await pool.query("SELECT provider_id FROM campaign_execution_steps WHERE id=$1", [f.adId])).rows[0].provider_id).toBe("1927321241775545764");
    const count = f.calls.length; await createAd(f); expect(f.calls).toHaveLength(count);
  });
  it("не принимает округлённый числовой номер при подтверждении", async () => {
    const f = await fixture(); await configure(f); const permit = await f.journal.dispatch(f.owner, f.run.id, f.adId, f.token);
    await expect(f.journal.observe(f.owner, f.run.id, f.adId, permit.dispatchId, { status: "applied", id: 1927321241775545764 })).rejects.toThrow();
    await expect(f.journal.verify(f.owner, f.run.id, f.adId, f.token, { id: 1927321241775545764, status: "DRAFT", campaignId: 101, groupId: 201, matchesRequest: true })).rejects.toThrow();
  });
  it("повтор подготовки возвращает те же два шага", async () => {
    const f = await fixture(); const result = await f.executor.prepareDraftContent(f.owner, f.run.id, "search", f.token);
    expect(result.steps.filter(step => ["configure_autotargeting", "create_draft_ad"].includes(step.kind)).map(step => step.id)).toEqual([f.targetingId, f.adId]);
  });
  it("не создаёт объявление до подтверждения настройки аудитории", async () => {
    const f = await fixture(); await expect(createAd(f)).rejects.toThrow(); expect(mutations(f)).toHaveLength(0);
  });
  it("потерянный ответ update восстанавливается чтением известного номера", async () => {
    const f = await fixture(); f.control.keywordMode = "lost_after";
    expect((await configure(f)).steps.find(step => step.id === f.targetingId)?.state).toBe("verified");
    await configure(f); expect(mutations(f)).toEqual([{ service: "keywords", method: "update" }]);
  });
  it("не повторяет неизвестный update без достигнутых настроек", async () => {
    const f = await fixture(); f.control.keywordMode = "lost_before";
    await expect(configure(f)).rejects.toThrow(); await expect(configure(f)).rejects.toThrow();
    expect((await f.journal.read(f.owner, f.run.id)).steps.find(step => step.id === f.targetingId)?.state).toBe("unknown"); expect(mutations(f)).toHaveLength(1);
  });
  it("явный отказ update не открывает создание объявления", async () => {
    const f = await fixture(); f.control.keywordMode = "rejected"; await configure(f); await configure(f);
    await expect(createAd(f)).rejects.toThrow(); expect(mutations(f)).toHaveLength(1);
  });
  it("не подтверждает частичную настройку", async () => {
    const f = await fixture(); f.control.keywordMode = "partial";
    await expect(configure(f)).rejects.toThrow(); await expect(createAd(f)).rejects.toThrow(); expect(f.ads).toHaveLength(0);
  });
  it("не подтверждает другой номер в ответе update", async () => {
    const f = await fixture(); f.control.keywordMode = "wrong_id";
    await expect(configure(f)).rejects.toThrow(); expect((await f.journal.read(f.owner, f.run.id)).steps.find(step => step.id === f.targetingId)?.state).toBe("unknown");
  });
  it("потерянный ответ после создания объявления не создаёт копию", async () => {
    const f = await fixture(); await configure(f); f.control.adMode = "lost_after";
    expect((await createAd(f)).steps.find(step => step.id === f.adId)?.state).toBe("verified"); await createAd(f);
    expect(f.ads).toHaveLength(1); expect(mutations(f).filter(call => call.service === "ads")).toHaveLength(1);
  });
  it("отсутствие объявления после неизвестного add не разрешает повтор", async () => {
    const f = await fixture(); await configure(f); f.control.adMode = "lost_before"; await createAd(f);
    expect((await createAd(f)).steps.find(step => step.id === f.adId)?.state).toBe("unknown"); expect(mutations(f).filter(call => call.service === "ads")).toHaveLength(1);
  });
  it("отказ создания объявления сохраняется без повтора", async () => {
    const f = await fixture(); await configure(f); f.control.adMode = "rejected"; await createAd(f);
    expect((await createAd(f)).steps.find(step => step.id === f.adId)?.state).toBe("rejected"); expect(mutations(f).filter(call => call.service === "ads")).toHaveLength(1);
  });
  it.each(["wrong_text", "wrong_id", "accepted", "targeting_changed", "parent_changed"])("не подтверждает изменённый результат объявления: %s", async mode => {
    const f = await fixture(); await configure(f); f.control.adMode = mode;
    await expect(createAd(f)).rejects.toThrow(); await expect(createAd(f)).rejects.toThrow();
    expect((await f.journal.read(f.owner, f.run.id)).steps.find(step => step.id === f.adId)?.state).toBe("applied"); expect(mutations(f).filter(call => call.service === "ads")).toHaveLength(1);
  });
  it("не добавляет второе объявление поверх найденного", async () => {
    const f = await fixture(); await configure(f); f.ads.push({ Id: 999, CampaignId: 101, AdGroupId: 201, Type: "TEXT_AD", Status: "DRAFT", State: "OFF" });
    await expect(createAd(f)).rejects.toThrow(); expect(mutations(f).filter(call => call.service === "ads")).toHaveLength(0);
  });
  it("не работает с активной кампанией", async () => {
    const f = await fixture(); f.native.State = "ON"; await expect(configure(f)).rejects.toThrow(); expect(mutations(f)).toHaveLength(0);
  });
  it("нулевую статистику проверяет до отправки", async () => {
    const f = await fixture(); f.native.Statistics.Impressions = 1; await expect(configure(f)).rejects.toThrow(); expect(mutations(f)).toHaveLength(0);
  });
  it("отличающиеся регионы запрещают отправку", async () => {
    const f = await fixture(); f.group.RegionIds = [55]; await expect(configure(f)).rejects.toThrow(); expect(mutations(f)).toHaveLength(0);
  });
  it("изменение исходного бизнеса делает подготовку устаревшей", async () => {
    const f = await fixture(); await pool.query("UPDATE businesses SET offer='Другое предложение' WHERE id=$1", [f.businessId]);
    await expect(configure(f)).rejects.toThrow(); expect(mutations(f)).toHaveLength(0);
  });
  it("отзыв подключения во время чтения запрещает отправку", async () => {
    const f = await fixture(); f.control.disconnectDuringRead = true; await expect(configure(f)).rejects.toThrow(); expect(mutations(f)).toHaveLength(0);
  });
  it("позднее наблюдение настройки блокирует следующий шаг", async () => {
    const f = await fixture(); await configure(f); const work = await f.journal.work(f.owner, f.run.id, f.targetingId, f.token);
    await f.journal.observe(f.owner, f.run.id, f.targetingId, work.dispatchId!, { status: "unknown" }); await expect(createAd(f)).rejects.toThrow(); expect(f.ads).toHaveLength(0);
  });
  it("чужой владелец не получает разрешение на отправку", async () => {
    const f = await fixture(); await expect(f.executor.step(randomUUID(), f.run.id, f.adId, f.token)).rejects.toThrow(); expect(mutations(f)).toHaveLength(0);
  });
  it("чужой кабинет не получает update", async () => {
    const f = await fixture(); f.control.wrongAccount = true; await expect(configure(f)).rejects.toThrow(); expect(mutations(f)).toHaveLength(0);
  });
  it("после истечения владения работает только новый процесс", async () => {
    const f = await fixture(); await pool.query("UPDATE campaign_executions SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [f.run.id]);
    await expect(configure(f)).rejects.toThrow(); expect(mutations(f)).toHaveLength(0);
    const token = (await f.journal.claim(f.owner, f.run.id)).leaseToken;
    expect((await f.executor.step(f.owner, f.run.id, f.targetingId, token)).steps.find(step => step.id === f.targetingId)?.state).toBe("verified");
  });
  it("одновременные процессы не создают два объявления", async () => {
    const f = await fixture(); await configure(f); await Promise.allSettled([createAd(f), createAd(f)]);
    expect(f.ads).toHaveLength(1); expect(mutations(f).filter(call => call.service === "ads")).toHaveLength(1);
  });
  it("отмена отменяет оба неотправленных шага", async () => {
    const f = await fixture(); await f.journal.cancel(f.owner, f.run.id);
    expect((await configure(f)).steps.find(step => step.id === f.targetingId)?.state).toBe("cancelled");
    expect((await createAd(f)).steps.find(step => step.id === f.adId)?.state).toBe("cancelled"); expect(mutations(f)).toHaveLength(0);
  });
  it("отсутствие автоматического условия не заменяется новым add", async () => {
    const f = await fixture(false); f.control.missingKeyword = true;
    await expect(f.executor.prepareDraftContent(f.owner, f.run.id, "search", f.token)).rejects.toThrow(); expect(mutations(f)).toHaveLength(0);
  });
  it("неизменяемый текст нельзя переписать в журнале", async () => {
    const f = await fixture(); await expect(pool.query("UPDATE campaign_execution_steps SET params='{}'::jsonb WHERE id=$1", [f.adId])).rejects.toThrow();
  });
  it("доказательство остановки не подменяет подтверждение объявления", async () => {
    const f = await fixture(); await configure(f); const permit = await f.journal.dispatch(f.owner, f.run.id, f.adId, f.token);
    await f.journal.observe(f.owner, f.run.id, f.adId, permit.dispatchId, { status: "applied", id: 401 }); await f.journal.settle(f.owner, f.run.id, f.adId, f.token);
    await expect(f.journal.verify(f.owner, f.run.id, f.adId, f.token, { id: 401, state: "SUSPENDED", matchesRequest: true })).rejects.toThrow();
    await expect(f.journal.verify(f.owner, f.run.id, f.adId, f.token, { id: 401, status: "DRAFT", campaignId: 101, groupId: 202, matchesRequest: true })).rejects.toThrow();
  });
});
