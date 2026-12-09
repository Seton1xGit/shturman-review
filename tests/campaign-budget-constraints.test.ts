import { describe, expect, it } from "vitest";
import { planCampaignBudget, type CampaignBudgetConstraints } from "../src/server/campaigns/budget-plan";
import { prepareCampaignRequests } from "../src/server/campaigns/direct-payload";

const input = { limitKopecks: 100000n, currency: "RUB", taxBasisPoints: 0, startsOn: "2030-01-01", endsOn: "2030-01-07", today: "2029-12-31" };
const constraints: CampaignBudgetConstraints = { minimumNetKopecks: 10000n, maximumNetKopecks: 50000n, channels: ["search", "network"] };
const gross = (net: bigint, rate: number) => (net * BigInt(10000 + rate) + 9999n) / 10000n;

describe("Ограничения распределения бюджета", () => {
  it("соблюдает потолок каждой кампании", () => {
    const result = planCampaignBudget({ ...input, constraints });
    expect(result.allocations.map(part => [part.channel, part.netKopecks])).toEqual([["search", 50000n], ["network", 50000n]]);
    expect(result.unallocatedKopecks).toBe(0n);
  });
  it("использует только сеть при запрещённом поиске", () => {
    const result = planCampaignBudget({ ...input, constraints: { ...constraints, channels: ["network"] } });
    expect(result.allocations.map(part => part.channel)).toEqual(["network"]); expect(result.allocations[0]!.netKopecks).toBe(50000n); expect(result.unallocatedKopecks).toBe(50000n);
  });
  it("не создаёт сетевую кампанию при разрешённом только поиске", () => {
    expect(planCampaignBudget({ ...input, constraints: { ...constraints, channels: ["search"] } }).allocations.map(part => part.channel)).toEqual(["search"]);
  });
  it("передаёт второму каналу остаток, когда первый достиг потолка", () => {
    const result = planCampaignBudget({ ...input, limitKopecks: 95000n, constraints });
    expect(result.allocations.map(part => part.netKopecks)).toEqual([50000n, 45000n]); expect(result.unallocatedKopecks).toBe(0n);
  });
  it("сохраняет нераспределённую сумму после достижения обоих потолков", () => {
    const result = planCampaignBudget({ ...input, limitKopecks: 250000n, constraints });
    expect(result.allocations).toHaveLength(2); expect(result.allocations.every(part => part.netKopecks === 50000n)).toBe(true); expect(result.unallocatedKopecks).toBe(150000n);
  });
  it("не дробит недостаточную для двух минимумов сумму", () => {
    const result = planCampaignBudget({ ...input, limitKopecks: 50000n, constraints: { ...constraints, minimumNetKopecks: 40000n, maximumNetKopecks: 60000n } });
    expect(result.allocations.map(part => part.netKopecks)).toEqual([50000n]);
  });
  it("отклоняет сумму ниже переданного минимума", () => {
    expect(() => planCampaignBudget({ ...input, limitKopecks: 39999n, constraints: { ...constraints, minimumNetKopecks: 40000n } })).toThrow();
  });
  it("сохраняет копейки и потолки при независимом округлении начислений", () => {
    const result = planCampaignBudget({ ...input, taxBasisPoints: 2200, constraints: { ...constraints, minimumNetKopecks: 5000n, maximumNetKopecks: 10001n } });
    expect(result.allocations.map(part => part.netKopecks)).toEqual([10001n, 10001n]); expect(result.allocations.map(part => part.grossKopecks)).toEqual([12202n, 12202n]); expect(result.unallocatedKopecks).toBe(75596n);
  });
  it("сохраняет канонический порядок независимо от порядка разрешений", () => {
    expect(planCampaignBudget({ ...input, constraints: { ...constraints, channels: ["network", "search"] } })).toEqual(planCampaignBudget({ ...input, constraints }));
  });
  it("передаёт запрет поиска в готовый запрос Директа", () => {
    const result = prepareCampaignRequests({ ...input, constraints: { ...constraints, channels: ["network"] } }, { name: "Тестовая кампания", timeZone: "Asia/Yekaterinburg", counterId: 123 });
    expect(result.requests).toHaveLength(1); const campaign = result.requests[0]!.Campaigns[0]!;
    expect(campaign.UnifiedCampaign.BiddingStrategy.Search).toEqual({ BiddingStrategyType: "SERVING_OFF" }); expect(campaign.UnifiedCampaign.BiddingStrategy.Network.BiddingStrategyType).toBe("WB_MAXIMUM_CLICKS");
  });
  it.each([
    { name: "null", value: null }, { name: "пропущенные поля", value: {} },
    { name: "нулевой минимум", value: { ...constraints, minimumNetKopecks: 0n } },
    { name: "отрицательный минимум", value: { ...constraints, minimumNetKopecks: -1n } },
    { name: "ноль вместо потолка", value: { ...constraints, maximumNetKopecks: 0n } },
    { name: "потолок ниже минимума", value: { ...constraints, maximumNetKopecks: 9999n } },
    { name: "нецелый денежный формат", value: { ...constraints, maximumNetKopecks: 50000 } },
    { name: "строка вместо суммы", value: { ...constraints, minimumNetKopecks: "10000" } },
    { name: "нет каналов", value: { ...constraints, channels: [] } },
    { name: "повтор канала", value: { ...constraints, channels: ["search", "search"] } },
    { name: "неизвестный канал", value: { ...constraints, channels: ["other"] } },
    { name: "пустая ячейка", value: { ...constraints, channels: Array<string>(1) } },
    { name: "переполнение денежного формата", value: { ...constraints, maximumNetKopecks: 9223372036854775808n } },
    { name: "лишнее поле", value: { ...constraints, canSpend: true } },
  ])("отвергает неверные ограничения: $name", ({ value }) => { expect(() => planCampaignBudget({ ...input, constraints: value as CampaignBudgetConstraints })).toThrow(); });
  it("не теряет деньги и не нарушает границы на крайних сочетаниях", () => {
    const channelSets: CampaignBudgetConstraints["channels"][] = [["search"], ["network"], ["search", "network"]];
    for (const rate of [0, 1, 2200, 10000]) for (const [minimum, maximum] of [[1n, 1n], [10001n, 30000n]]) for (const channels of channelSets) {
      const minimumGross = gross(minimum!, rate);
      for (const limit of [minimumGross - 1n, minimumGross, minimumGross * 2n - 1n, minimumGross * 2n, minimumGross * 3n, minimumGross * 10n + 123n]) {
        const args = { ...input, limitKopecks: limit, taxBasisPoints: rate, constraints: { minimumNetKopecks: minimum!, maximumNetKopecks: maximum!, channels } };
        if (limit < minimumGross) { expect(() => planCampaignBudget(args)).toThrow(); continue; }
        const result = planCampaignBudget(args); let reserved = 0n;
        for (const part of result.allocations) {
          expect(channels).toContain(part.channel); expect(part.netKopecks >= minimum!).toBe(true); expect(part.netKopecks <= maximum!).toBe(true);
          expect(part.grossKopecks).toBe(gross(part.netKopecks, rate)); reserved += part.grossKopecks;
        }
        expect(new Set(result.allocations.map(part => part.channel)).size).toBe(result.allocations.length);
        expect(reserved + result.unallocatedKopecks).toBe(limit); expect(result.unallocatedKopecks >= 0n).toBe(true);
      }
    }
  });
});
