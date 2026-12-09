import { describe, it, expect, vi } from "vitest";
import { DirectClient } from "../src/server/integrations/yandex-direct";
import { DirectCampaignInventory } from "../src/server/integrations/direct-campaign-inventory";
import type { ExecutionCampaign } from "../src/server/campaigns/execution-store";

const expected: ExecutionCampaign = { Name: "Fixture · sht:unique:search", StartDate: "2030-01-01", EndDate: "2030-01-07", TimeZone: "Europe/Moscow", UnifiedCampaign: { BiddingStrategy: { Search: { BiddingStrategyType: "WB_MAXIMUM_CLICKS", WbMaximumClicks: { CustomPeriodBudget: { SpendLimit: 2100000000, StartDate: "2030-01-01", EndDate: "2030-01-07", AutoContinue: "NO" } } }, Network: { BiddingStrategyType: "SERVING_OFF" } }, CounterIds: { Items: [123] }, AttributionModel: "AUTO", Settings: [{ Option: "ALTERNATIVE_TEXTS_ENABLED", Value: "NO" }] } };
function row() {
  return { Id: 101, Name: expected.Name, Type: "UNIFIED_CAMPAIGN" as const, Currency: "RUB", StartDate: expected.StartDate, EndDate: expected.EndDate, TimeZone: expected.TimeZone, State: "OFF" as "OFF" | "UNKNOWN", Status: "DRAFT" as const, Statistics: { Clicks: 0, Impressions: 0 }, UnifiedCampaign: { BiddingStrategy: { Search: { BiddingStrategyType: "WB_MAXIMUM_CLICKS", WbMaximumClicks: { CustomPeriodBudget: { SpendLimit: 2100000000, StartDate: expected.StartDate, EndDate: expected.EndDate, AutoContinue: "NO" }, BudgetType: "CUSTOM_PERIOD_BUDGET", BidCeiling: null as number | null }, BudgetIncreasePercent: 0 }, Network: { BiddingStrategyType: "SERVING_OFF" } }, CounterIds: { Items: [123] }, AttributionModel: "AUTO", Settings: [{ Option: "ALTERNATIVE_TEXTS_ENABLED", Value: "NO" }], PackageBiddingStrategy: null as unknown } };
}
function fixture(results: unknown[]) {
  let index = 0;
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ result: results[index++] }));
  return { fetcher, service: new DirectCampaignInventory(new DirectClient({ token: "fixture-token", fetcher })) };
}
describe("Чтение и сверка кампаний Директа", () => {
  it("читает точную кампанию фиксированным методом", async () => {
    const f = fixture([{ Campaigns: [row()] }]); expect((await f.service.find(expected, "RUB", 101))?.Id).toBe(101);
    const [url, options] = f.fetcher.mock.calls[0]!; expect(url).toBe("https://api.direct.yandex.com/json/v501/campaigns");
    expect(JSON.parse(String(options?.body))).toMatchObject({ method: "get", params: { SelectionCriteria: { Ids: [101] }, Page: { Limit: 100, Offset: 0 }, UnifiedCampaignFieldNames: expect.arrayContaining(["PackageBiddingStrategy", "BiddingStrategy"]) } });
  });
  it("полностью читает страницы для поиска маркера", async () => {
    const first = { ...row(), Id: 1, Name: "Чужая кампания" }, f = fixture([{ Campaigns: [first], LimitedBy: 1 }, { Campaigns: [row()] }]);
    expect((await f.service.find(expected, "RUB"))?.Id).toBe(101);
    expect(JSON.parse(String(f.fetcher.mock.calls[1]?.[1]?.body)).params.Page.Offset).toBe(1);
  });
  it("неподдержанная стратегия посторонней кампании не становится совпадением", async () => {
    const other = { ...row(), Name: "Чужая", UnifiedCampaign: { BiddingStrategy: "different" } };
    expect(await fixture([{ Campaigns: [other] }]).service.find(expected, "RUB")).toBeNull();
  });
  it("не находит отсутствующий маркер", async () => { expect(await fixture([{ Campaigns: [] }]).service.find(expected, "RUB")).toBeNull(); });
  it("два совпадения не выбирает автоматически", async () => {
    await expect(fixture([{ Campaigns: [row(), { ...row(), Id: 102 }] }]).service.find(expected, "RUB")).rejects.toThrow();
  });
  it("повтор номера между страницами запрещён", async () => {
    await expect(fixture([{ Campaigns: [row()], LimitedBy: 1 }, { Campaigns: [row()] }]).service.all()).rejects.toThrow();
  });
  it.each([{ body: {} }, { body: { Campaigns: null } }, { body: { Campaigns: [], LimitedBy: 1 } }, { body: { Campaigns: [row()], LimitedBy: 2 } }, { body: { Campaigns: [row()], LimitedBy: 0 } }, { body: { Campaigns: [row()], LimitedBy: "1" } }])("не выдаёт повреждённый ответ за полный: $body", async ({ body }) => { await expect(fixture([body]).service.all()).rejects.toThrow(); });
  it("известный номер не подменяется чужим", async () => { await expect(fixture([{ Campaigns: [{ ...row(), Id: 102 }] }]).service.byId(101)).rejects.toThrow(); });
  it("известный номер с другим именем не принимается", async () => { await expect(fixture([{ Campaigns: [{ ...row(), Name: "Другая" }] }]).service.find(expected, "RUB", 101)).rejects.toThrow(); });
  it("усечённое точное чтение не принимается", async () => { await expect(fixture([{ Campaigns: [row()], LimitedBy: 1 }]).service.byId(101)).rejects.toThrow(); });
  it("прекращает незавершённый обход на установленном пределе", async () => {
    const results = Array.from({ length: 100 }, (_, index) => ({ Campaigns: [{ ...row(), Id: index + 1 }], LimitedBy: index + 1 })); const f = fixture(results);
    await expect(f.service.all()).rejects.toThrow("слишком большой"); expect(f.fetcher).toHaveBeenCalledTimes(100);
  });
  it.each([
    { label: "валюта", change: (r: ReturnType<typeof row>) => { r.Currency = "USD"; } },
    { label: "дата", change: (r: ReturnType<typeof row>) => { r.EndDate = "2030-01-08"; } },
    { label: "часовой пояс", change: (r: ReturnType<typeof row>) => { r.TimeZone = "Asia/Yekaterinburg"; } },
    { label: "бюджет", change: (r: ReturnType<typeof row>) => { r.UnifiedCampaign.BiddingStrategy.Search.WbMaximumClicks.CustomPeriodBudget!.SpendLimit++; } },
    { label: "продление", change: (r: ReturnType<typeof row>) => { r.UnifiedCampaign.BiddingStrategy.Search.WbMaximumClicks.CustomPeriodBudget!.AutoContinue = "YES"; } },
    { label: "тип бюджета", change: (r: ReturnType<typeof row>) => { r.UnifiedCampaign.BiddingStrategy.Search.WbMaximumClicks.BudgetType = "WEEKLY_BUDGET"; } },
    { label: "потолок ставки", change: (r: ReturnType<typeof row>) => { r.UnifiedCampaign.BiddingStrategy.Search.WbMaximumClicks.BidCeiling = 10; } },
    { label: "рост бюджета", change: (r: ReturnType<typeof row>) => { r.UnifiedCampaign.BiddingStrategy.Search.BudgetIncreasePercent = 20; } },
    { label: "счётчик", change: (r: ReturnType<typeof row>) => { r.UnifiedCampaign.CounterIds.Items = [999]; } },
    { label: "дубли счётчика", change: (r: ReturnType<typeof row>) => { r.UnifiedCampaign.CounterIds.Items = [123, 123]; } },
    { label: "атрибуция", change: (r: ReturnType<typeof row>) => { r.UnifiedCampaign.AttributionModel = "LC"; } },
    { label: "настройка", change: (r: ReturnType<typeof row>) => { r.UnifiedCampaign.Settings[0]!.Value = "YES"; } },
    { label: "повтор настройки", change: (r: ReturnType<typeof row>) => { r.UnifiedCampaign.Settings.push(r.UnifiedCampaign.Settings[0]!); } },
    { label: "пакетная стратегия", change: (r: ReturnType<typeof row>) => { r.UnifiedCampaign.PackageBiddingStrategy = { StrategyId: 999 }; } },
    { label: "состояние", change: (r: ReturnType<typeof row>) => { r.State = "UNKNOWN"; } },
  ])("не принимает изменённый параметр: $label", async ({ change }) => { const r = row(); change(r); await expect(fixture([{ Campaigns: [r] }]).service.find(expected, "RUB", 101)).rejects.toThrow(); });
  it("наличие объявления не является пустой кампанией", async () => {
    const r = row(); const f = fixture([{ Ads: [{ Id: 1, CampaignId: 101 }] }]); expect(await f.service.emptyAndUnserved(r)).toBe(false);
  });
  it("пустая кампания без показов подтверждается отдельным чтением объявлений", async () => { expect(await fixture([{ Ads: [] }]).service.emptyAndUnserved(row())).toBe(true); });
  it("принимает подтверждённый настоящим API пустой объект без объявлений", async () => { expect(await fixture([{}]).service.emptyAndUnserved(row())).toBe(true); });
  it.each([{ body: { unexpected: true } }, { body: { LimitedBy: 1 } }, { body: [] }])("не подменяет неполный непустой ответ отсутствием объявлений: $body", async ({ body }) => { await expect(fixture([body]).service.emptyAndUnserved(row())).rejects.toThrow(); });
  it("не доверяет объявлениям из другой кампании", async () => { await expect(fixture([{ Ads: [{ Id: 1, CampaignId: 102 }] }]).service.emptyAndUnserved(row())).rejects.toThrow(); });
  it("показы запрещают подтверждение пустой кампании", async () => { const r = row(); r.Statistics.Impressions = 1; const f = fixture([]); expect(await f.service.emptyAndUnserved(r)).toBe(false); expect(f.fetcher).not.toHaveBeenCalled(); });
});
