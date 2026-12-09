import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { CampaignExecutionStore } from "../src/server/campaigns/execution-store";
import { CampaignExecutor } from "../src/server/campaigns/execution";
import { draftConfig, financialDraftFixture } from "./helpers/financial-draft-fixture";

let pool: Pool;
const owners: string[] = [];
beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: database, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-18T10:00:00Z")); });
afterEach(async () => { vi.useRealTimers(); await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

async function fixture() {
  const f = await financialDraftFixture(pool, owners), journal = new CampaignExecutionStore(pool);
  const run = await journal.prepareFinancialDrafts(f.owner, f.input), token = (await journal.claim(f.owner, run.id)).leaseToken;
  const campaigns: Record<string, unknown>[] = [], groups: Record<string, unknown>[] = [], keywords: Record<string, unknown>[] = [], ads: Record<string, unknown>[] = [];
  const calls: { service: string; method: string }[] = [];
  const control = { lostService: "", lostBefore: false, lost: false, wrongAccount: false, acceptedAd: false, parentChanged: false, changeAnalyticsOnRead: false, expireOnAd: false };
  const selected = (rows: Record<string, unknown>[], params: Record<string, unknown>) => {
    const selection = params.SelectionCriteria as Record<string, unknown> | undefined;
    return rows.filter(row => (!Array.isArray(selection?.Ids) || selection.Ids.some(value => String(value) === String(row.Id))) &&
      (!Array.isArray(selection?.CampaignIds) || selection.CampaignIds.includes(row.CampaignId)) &&
      (!Array.isArray(selection?.AdGroupIds) || selection.AdGroupIds.includes(row.AdGroupId)));
  };
  const fetcher: typeof fetch = async (url, options) => {
    const service = new URL(String(url)).pathname.split("/").at(-1)!, body = JSON.parse(String(options?.body));
    calls.push({ service, method: body.method });
    if (body.method === "get") {
      if (service === "ads" && control.changeAnalyticsOnRead) {
        control.changeAnalyticsOnRead = false;
        await pool.query("UPDATE metrika_connections SET counter_id=124 WHERE business_id=$1", [f.businessId]);
      }
      if (service === "clients") return Response.json({ result: { Clients: [{ ClientId: control.wrongAccount ? 999 : 123, Login: "financial-draft-fixture", Currency: "RUB", Type: "CLIENT", Archived: "NO" }] } });
      const rows = service === "campaigns" ? campaigns : service === "adgroups" ? groups : service === "keywords" ? keywords : service === "ads" ? ads : null;
      if (!rows) throw Error("Unsupported fixture read");
      const names = { campaigns: "Campaigns", adgroups: "AdGroups", keywords: "Keywords", ads: "Ads" } as const;
      const name = names[service as keyof typeof names];
      const result = selected(rows, body.params);
      return Response.json({ result: result.length || service === "campaigns" || service === "keywords" ? { [name]: result } : {} });
    }
    if (service === "dictionaries" && body.method === "getGeoRegions") return Response.json({ result: { GeoRegions: [{ GeoRegionId: 54, GeoRegionName: "Екатеринбург", ParentGeoRegionNames: { Items: [] } }] } });
    if (!((service === "campaigns" || service === "adgroups" || service === "ads") && body.method === "add") && !(service === "keywords" && body.method === "update")) throw Error("Forbidden advertising method");
    const lose = control.lostService === service && !control.lost;
    if (lose) { control.lost = true; if (control.lostBefore) throw Error("Fixture connection lost before apply"); }
    let id: number | string;
    if (service === "campaigns") {
      id = 101 + campaigns.length;
      const value = structuredClone(body.params.Campaigns[0]);
      campaigns.push({ ...value, Id: id, State: "OFF", Status: "DRAFT", Type: "UNIFIED_CAMPAIGN", Currency: "RUB", Statistics: { Clicks: 0, Impressions: 0 }, UnifiedCampaign: { ...value.UnifiedCampaign, PackageBiddingStrategy: null } });
    } else if (service === "adgroups") {
      id = 201 + groups.length;
      const value = structuredClone(body.params.AdGroups[0]);
      groups.push({ ...value, Id: id, Type: "UNIFIED_AD_GROUP", Status: "DRAFT", RestrictedRegionIds: null, NegativeKeywords: null, NegativeKeywordSharedSetIds: null, TrackingParams: null });
      keywords.push({ Id: 301 + keywords.length, Keyword: "---autotargeting", CampaignId: value.CampaignId, AdGroupId: id, State: "ON", Status: "ACCEPTED", AutotargetingSettings: { Categories: { Exact: "YES", Narrow: "NO", Alternative: "NO", Accessory: "NO", Broader: "NO" }, BrandOptions: { WithoutBrands: "YES", WithAdvertiserBrand: "NO", WithCompetitorsBrand: "NO" } } });
    } else if (service === "keywords") {
      const update = body.params.Keywords[0], value = keywords.find(item => item.Id === update.Id);
      if (!value) throw Error("Unknown keyword");
      value.AutotargetingSettings = structuredClone(update.AutotargetingSettings); id = update.Id;
    } else {
      id = (1927321241775545764n + BigInt(ads.length)).toString();
      const value = body.params.Ads[0], material = value.ResponsiveAd, parent = groups.find(group => group.Id === value.AdGroupId)!;
      ads.push({ Id: id, CampaignId: parent.CampaignId, AdGroupId: parent.Id, Type: "RESPONSIVE_AD", State: "OFF", Status: control.acceptedAd ? "ACCEPTED" : "DRAFT", ResponsiveAd: {
        Titles: material.Titles.map((Title: string) => ({ Title })), Texts: material.Texts.map((Text: string) => ({ Text })), Href: material.Href,
        DisplayUrlPath: null, SitelinkSetId: null, AdImages: null, VideoExtensions: null, PriceExtension: null, BusinessId: null, AdExtensions: [],
      } });
      if (control.parentChanged) campaigns.find(item => item.Id === parent.CampaignId)!.State = "ON";
      if (control.expireOnAd) { control.expireOnAd = false; await pool.query("UPDATE campaign_executions SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [run.id]); }
    }
    if (lose) throw Error("Fixture response lost after apply");
    return Response.json({ result: { [body.method === "update" ? "UpdateResults" : "AddResults"]: [{ Id: id }] } });
  };
  return { ...f, journal, run, token, campaigns, groups, keywords, ads, calls, control, executor: new CampaignExecutor(pool, draftConfig, fetcher) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const changes = (f: Fixture) => f.calls.filter(item => !["get", "getGeoRegions"].includes(item.method));

async function createParents(f: Fixture) {
  for (const step of f.run.steps) await f.executor.step(f.owner, f.run.id, step.id, f.token);
}
async function createChannel(f: Fixture, channel: "search" | "network") {
  const grouped = await f.journal.prepareDraftGroup(f.owner, f.run.id, channel, f.token);
  await f.executor.step(f.owner, f.run.id, grouped.steps.find(step => step.channel === channel && step.kind === "create_draft_group")!.id, f.token);
  const content = await f.executor.prepareDraftContent(f.owner, f.run.id, channel, f.token);
  for (const kind of ["configure_autotargeting", "create_draft_ad"]) await f.executor.step(f.owner, f.run.id, content.steps.find(step => step.channel === channel && step.kind === kind)!.id, f.token);
}
async function complete(f: Fixture) {
  await createParents(f); await createChannel(f, "network"); await createChannel(f, "search");
  return f.executor.verifyFinancialDrafts(f.owner, f.run.id, f.token);
}

describe("Полный двухканальный путь прямого API с тестовыми ответами", () => {
  it("создаёт оба канала, группы, аудитории и точные номера объявлений без модерации", async () => {
    const f = await fixture(), result = await complete(f);
    expect(result).toMatchObject({ draftsReady: true, canSpend: false, financialPlanId: f.financial.id });
    expect(f.campaigns).toHaveLength(2); expect(f.groups).toHaveLength(2); expect(f.ads).toHaveLength(2);
    expect(result.steps.filter(step => step.kind === "create_draft_ad").map(step => step.providerId)).toEqual(["1927321241775545764", "1927321241775545765"]);
    expect(result.steps.every(step => step.state === "verified" && !step.needsReconciliation)).toBe(true);
    expect(changes(f)).toEqual([{ service: "campaigns", method: "add" }, { service: "campaigns", method: "add" }, { service: "adgroups", method: "add" }, { service: "keywords", method: "update" }, { service: "ads", method: "add" }, { service: "adgroups", method: "add" }, { service: "keywords", method: "update" }, { service: "ads", method: "add" }]);
    const count = changes(f).length;
    for (const step of result.steps) await f.executor.step(f.owner, f.run.id, step.id, f.token);
    expect(changes(f)).toHaveLength(count);
  });
  it.each(["campaigns", "adgroups", "keywords", "ads"])("потеря ответа %s не создаёт копию", async service => {
    const f = await fixture(); f.control.lostService = service;
    expect((await complete(f)).draftsReady).toBe(true);
    expect(f.control.lost).toBe(true); expect(changes(f).filter(item => item.service === service)).toHaveLength(2);
  });
  it("не повторяет создание с неизвестным результатом и не объявляет готовность", async () => {
    const f = await fixture(); f.control.lostService = "campaigns"; f.control.lostBefore = true;
    await f.executor.step(f.owner, f.run.id, f.run.steps[0]!.id, f.token);
    await f.executor.step(f.owner, f.run.id, f.run.steps[0]!.id, f.token);
    expect(changes(f)).toHaveLength(1); expect(f.campaigns).toHaveLength(0);
    await expect(f.executor.verifyFinancialDrafts(f.owner, f.run.id, f.token)).rejects.toThrow();
  });
  it.each(["ON", "ACCEPTED"])("повторная проверка всех каналов отвергает ручное изменение: %s", async value => {
    const f = await fixture(); await complete(f);
    if (value === "ON") f.campaigns[0]!.State = value; else f.ads[0]!.Status = value;
    const count = changes(f).length;
    await expect(f.executor.verifyFinancialDrafts(f.owner, f.run.id, f.token)).rejects.toThrow();
    expect(changes(f)).toHaveLength(count);
  });
  it("не принимает неполный проход и лишнее объявление за готовый результат", async () => {
    const f = await fixture(); await createParents(f); await createChannel(f, "network");
    await expect(f.executor.verifyFinancialDrafts(f.owner, f.run.id, f.token)).rejects.toThrow();
    await createChannel(f, "search"); f.ads.push({ ...structuredClone(f.ads[0]), Id: "1927321241775545766" });
    await expect(f.executor.verifyFinancialDrafts(f.owner, f.run.id, f.token)).rejects.toThrow();
  });
  it("смена аналитики во время итогового чтения не выдаёт готовность", async () => {
    const f = await fixture(); await complete(f); const count = changes(f).length;
    f.control.changeAnalyticsOnRead = true;
    await expect(f.executor.verifyFinancialDrafts(f.owner, f.run.id, f.token)).rejects.toMatchObject({ status: 409 });
    expect(f.control.changeAnalyticsOnRead).toBe(false); expect(changes(f)).toHaveLength(count);
    expect((await pool.query("SELECT reserved_kopecks::text amount FROM budget_plans WHERE id=$1", [f.planId])).rows[0].amount).toBe("1000000");
  });
  it("поздний ответ после утраты права сохраняется и сверяется новым обработчиком без копии", async () => {
    const f = await fixture(); await createParents(f);
    const grouped = await f.journal.prepareDraftGroup(f.owner, f.run.id, "network", f.token);
    await f.executor.step(f.owner, f.run.id, grouped.steps.find(step => step.channel === "network" && step.kind === "create_draft_group")!.id, f.token);
    const content = await f.executor.prepareDraftContent(f.owner, f.run.id, "network", f.token);
    await f.executor.step(f.owner, f.run.id, content.steps.find(step => step.kind === "configure_autotargeting")!.id, f.token);
    const ad = content.steps.find(step => step.kind === "create_draft_ad")!;
    f.control.expireOnAd = true;
    await expect(f.executor.step(f.owner, f.run.id, ad.id, f.token)).rejects.toMatchObject({ status: 409 });
    expect(f.ads).toHaveLength(1);
    const next = await f.journal.claim(f.owner, f.run.id);
    expect(next.leaseToken).not.toBe(f.token);
    const recovered = await f.executor.step(f.owner, f.run.id, ad.id, next.leaseToken);
    expect(recovered.steps.find(step => step.id === ad.id)).toMatchObject({ state: "verified", providerId: "1927321241775545764" });
    expect(changes(f).filter(item => item.service === "ads")).toHaveLength(1);
  });
  it("истечение права и другой кабинет не разрешают отправку", async () => {
    const f = await fixture(); f.control.wrongAccount = true;
    await expect(f.executor.step(f.owner, f.run.id, f.run.steps[0]!.id, f.token)).rejects.toThrow();
    expect(changes(f)).toHaveLength(0); f.control.wrongAccount = false;
    await pool.query("UPDATE campaign_executions SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [f.run.id]);
    await expect(f.executor.step(f.owner, f.run.id, f.run.steps[0]!.id, f.token)).rejects.toThrow();
    expect(changes(f)).toHaveLength(0);
  });
});
