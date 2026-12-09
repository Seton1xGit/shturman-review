import { describe, expect, it } from "vitest";
import { prepareCampaignRequests } from "../src/server/campaigns/direct-payload";

const money = { limitKopecks: 100000n, currency: "RUB", taxBasisPoints: 0, startsOn: "2030-01-01", endsOn: "2030-01-07", today: "2029-12-31" };
const settings = { name: "Проверочный салон", timeZone: "Asia/Yekaterinburg", counterId: 123456 };
describe("Запросы кампаний с ограничением на период", () => {
  it("передаёт в Директ точные микроединицы и отключает автопродление", () => {
    const result = prepareCampaignRequests(money, settings);
    expect(result.requests).toHaveLength(2);
    const [search, network] = result.requests.map(request => request.Campaigns[0]);
    expect(search?.UnifiedCampaign.BiddingStrategy.Search.WbMaximumClicks?.CustomPeriodBudget).toEqual({ SpendLimit: 530000000, StartDate: "2030-01-01", EndDate: "2030-01-07", AutoContinue: "NO" });
    expect(network?.UnifiedCampaign.BiddingStrategy.Network.WbMaximumClicks?.CustomPeriodBudget.SpendLimit).toBe(470000000);
    expect(search?.UnifiedCampaign.BiddingStrategy.Network.BiddingStrategyType).toBe("SERVING_OFF");
    expect(network?.UnifiedCampaign.BiddingStrategy.Search.BiddingStrategyType).toBe("SERVING_OFF");
    const text = JSON.stringify(result.requests);
    expect(text).not.toContain("WeeklySpendLimit");
    expect(text).not.toContain("DailyBudget");
    expect(text).not.toContain("BudgetIncreasePercent");
    expect(text).not.toContain('"AutoContinue":"YES"');
  });
  it("сохраняет даты, аналитику и запрещает непроверенные альтернативные тексты", () => {
    const request = prepareCampaignRequests(money, settings).requests[0]?.Campaigns[0];
    expect(request).toMatchObject({ StartDate: money.startsOn, EndDate: money.endsOn, TimeZone: settings.timeZone, UnifiedCampaign: { CounterIds: { Items: [123456] }, AttributionModel: "AUTO" } });
    expect(request?.UnifiedCampaign.Settings).toContainEqual({ Option: "ALTERNATIVE_TEXTS_ENABLED", Value: "NO" });
  });
  it("вычитает начисления перед передачей денежного ограничения площадке", () => {
    const request = prepareCampaignRequests({ ...money, limitKopecks: 42700n, taxBasisPoints: 2200 }, settings).requests[0]?.Campaigns[0];
    expect(request?.UnifiedCampaign.BiddingStrategy.Search.WbMaximumClicks?.CustomPeriodBudget.SpendLimit).toBe(350000000);
  });
  it.each([{ counterId: 0 }, { counterId: 1.5 }, { timeZone: "invalid" }, { name: "" }, { name: "a".repeat(256) }])("не готовит неполные параметры кампании", change => {
    expect(() => prepareCampaignRequests(money, { ...settings, ...change })).toThrow();
  });
  it("не округляет слишком большие денежные значения через Number", () => {
    expect(() => prepareCampaignRequests({ ...money, limitKopecks: 10000000000000n }, settings)).toThrow();
  });
});
