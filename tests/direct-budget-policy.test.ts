import { describe, expect, it } from "vitest";
import type { DirectFinancialSnapshot } from "../src/server/integrations/direct-financials";
import { prepareDirectBudgetRequests } from "../src/server/campaigns/direct-budget-policy";

function account(): DirectFinancialSnapshot {
  return {
    clientId: "123", countryId: 225, currency: "RUB", type: "CLIENT",
    vat: { raw: 22, unit: "unverified" }, channels: ["search", "network"],
    limits: { minDailyBudgetForPeriodMicros: 300000000n, maxDailyBudgetForPeriodMicros: 10000000000000n, minimumWeeklySpendLimitMicros: 300000000n },
  };
}
const input = { limitKopecks: 100000n, startsOn: "2026-11-19", endsOn: "2026-11-25", today: "2026-11-18" };
const settings = { name: "Студия", timeZone: "Asia/Yekaterinburg", counterId: 123 };

describe("Опубликованные правила бюджета Директа", () => {
  it("соединяет профиль кабинета с существующим распределением и сохраняет неизвестные начисления", () => {
    const snapshot = account();
    const result = prepareDirectBudgetRequests(snapshot, input, settings);
    expect(result.plan.taxBasisPoints).toBe(2200);
    expect(result.plan.days).toBe(7);
    expect(result.plan.allocations.map(part => part.channel)).toEqual(["search", "network"]);
    expect(result.constraints).toEqual({ minimumNetKopecks: 35000n, maximumNetKopecks: 1000000000n, channels: ["search", "network"] });
    expect(result.policy).toMatchObject({ id: "direct-ru-rub-2026-v1", reviewedOn: "2026-11-18", validThrough: "2026-12-31", vatBasisPoints: 2200 });
    expect(result.policy.sources).toContain("https://yandex.ru/support/direct/ru/payments/faq");
    expect(result.admission).toEqual({ canSpend: false, otherCharges: "unverified" });
    expect(snapshot.vat).toEqual({ raw: 22, unit: "unverified" });
    expect(result.requests).toHaveLength(2);
    for (const request of result.requests) {
      const campaign = request.Campaigns[0]!;
      for (const strategy of Object.values(campaign.UnifiedCampaign.BiddingStrategy)) {
        if (strategy.BiddingStrategyType === "WB_MAXIMUM_CLICKS") expect(strategy.WbMaximumClicks!.CustomPeriodBudget.AutoContinue).toBe("NO");
      }
    }
  });
  it.each([1, 5, 6, 7, 20, 43])("вычисляет минимум для %i полных дней без умножения справочного пола на срок", days => {
    const endsOn = new Date(Date.UTC(2026, 10, 19 + days - 1)).toISOString().slice(0, 10);
    const result = prepareDirectBudgetRequests(account(), { ...input, endsOn, limitKopecks: 10000000n }, settings);
    expect(result.constraints.minimumNetKopecks).toBe(BigInt(Math.max(300, 50 * days)) * 100n);
  });
  it("принимает ровно минимальную сумму с налогом и отвергает недостающую копейку", () => {
    const result = prepareDirectBudgetRequests(account(), { ...input, limitKopecks: 42700n }, settings);
    expect(result.plan.allocations).toEqual([{ channel: "search", netKopecks: 35000n, grossKopecks: 42700n }]);
    expect(() => prepareDirectBudgetRequests(account(), { ...input, limitKopecks: 42699n }, settings)).toThrow();
  });
  it("округляет справочный минимум вверх и максимум вниз, оставляет лишние деньги нераспределёнными", () => {
    const snapshot = account();
    snapshot.limits.minDailyBudgetForPeriodMicros = 400000001n;
    snapshot.limits.maxDailyBudgetForPeriodMicros = 500009999n;
    const result = prepareDirectBudgetRequests(snapshot, { ...input, limitKopecks: 200000n }, settings);
    expect(result.constraints.minimumNetKopecks).toBe(40001n);
    expect(result.constraints.maximumNetKopecks).toBe(50000n);
    expect(result.plan.allocations.map(part => part.netKopecks)).toEqual([50000n, 50000n]);
    expect(result.plan.unallocatedKopecks).toBe(78000n);
  });
  it("не подменяет периодный минимум недельным", () => {
    const snapshot = account(); snapshot.limits.minimumWeeklySpendLimitMicros = 999000000000n;
    expect(prepareDirectBudgetRequests(snapshot, input, settings).constraints.minimumNetKopecks).toBe(35000n);
  });
  it("соблюдает запрет поиска в настоящем запросе кампании", () => {
    const snapshot = account(); snapshot.channels = ["network"];
    const result = prepareDirectBudgetRequests(snapshot, input, settings);
    expect(result.plan.allocations.map(part => part.channel)).toEqual(["network"]);
    expect(result.requests[0]!.Campaigns[0]!.UnifiedCampaign.BiddingStrategy.Search).toEqual({ BiddingStrategyType: "SERVING_OFF" });
  });
  it("не теряет точность при большом справочном потолке", () => {
    const snapshot = account(); snapshot.limits.maxDailyBudgetForPeriodMicros = 9223372036854775807n;
    const result = prepareDirectBudgetRequests(snapshot, { ...input, limitKopecks: 2000000000000n }, settings);
    expect(result.constraints.maximumNetKopecks).toBe(900719925474n);
    for (const request of result.requests) {
      const strategies = request.Campaigns[0]!.UnifiedCampaign.BiddingStrategy;
      const strategy = strategies.Search.BiddingStrategyType === "WB_MAXIMUM_CLICKS" ? strategies.Search : strategies.Network;
      expect(Number.isSafeInteger(strategy.WbMaximumClicks!.CustomPeriodBudget.SpendLimit)).toBe(true);
    }
  });
  it.each([null, 0, 0.22, 20, 21.999, 23, NaN, Infinity])("отвергает несогласованное исходное значение НДС %s", raw => {
    const snapshot = account(); snapshot.vat.raw = raw;
    expect(() => prepareDirectBudgetRequests(snapshot, input, settings)).toThrow();
  });
  it.each([{ countryId: 149 }, { type: "SUBCLIENT" }, { currency: "USD" }, { channels: [] }, { channels: ["search", "search"] }])("не применяет политику к неподдержанному профилю %j", patch => {
    expect(() => prepareDirectBudgetRequests({ ...account(), ...patch } as DirectFinancialSnapshot, input, settings)).toThrow();
  });
  it.each([
    { today: "2026-11-17" }, { today: "2027-01-01", startsOn: "2027-01-02", endsOn: "2027-01-08" },
    { endsOn: "2027-01-01" }, { startsOn: "2026-11-18" }, { endsOn: "2026-11-18" },
    { startsOn: "2026-11-31" }, { endsOn: "не дата" },
  ])("не выдаёт расчёт для неподтверждённого или неверного срока %j", patch => {
    expect(() => prepareDirectBudgetRequests(account(), { ...input, ...patch }, settings)).toThrow();
  });
  it.each([0n, -1n, 9223372036854775808n])("отвергает повреждённый предел справочника %s", amount => {
    const snapshot = account(); snapshot.limits.maxDailyBudgetForPeriodMicros = amount;
    expect(() => prepareDirectBudgetRequests(snapshot, input, settings)).toThrow();
  });
  it("отвергает несовместимые минимум и максимум после перевода в копейки", () => {
    const snapshot = account(); snapshot.limits.minDailyBudgetForPeriodMicros = 400000001n;
    snapshot.limits.maxDailyBudgetForPeriodMicros = 400009999n;
    expect(() => prepareDirectBudgetRequests(snapshot, input, settings)).toThrow();
  });
  it("при разных бюджетах начисляет налог каждой части и сохраняет общий предел", () => {
    for (const amount of [42700n, 85399n, 85400n, 100001n, 987653n]) {
      const result = prepareDirectBudgetRequests(account(), { ...input, limitKopecks: amount }, settings);
      const reserved = result.plan.allocations.reduce((sum, part) => {
        expect(part.grossKopecks).toBe((part.netKopecks * 12200n + 9999n) / 10000n);
        expect(part.netKopecks).toBeGreaterThanOrEqual(35000n);
        return sum + part.grossKopecks;
      }, 0n);
      expect(reserved).toBeLessThanOrEqual(amount);
      expect(reserved + result.plan.unallocatedKopecks).toBe(amount);
    }
  });
});
