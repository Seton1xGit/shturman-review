import { describe, expect, it } from "vitest";
import { grossAmount } from "../src/server/budgeting/money";
import { planCampaignBudget, todayInTimeZone } from "../src/server/campaigns/budget-plan";

const input = { limitKopecks: 100000n, currency: "RUB", taxBasisPoints: 0, startsOn: "2030-01-01", endsOn: "2030-01-07", today: "2029-12-31" };
describe("Бюджет перед подготовкой кампаний", () => {
  it("распределяет деньги между поиском и сетью, сохраняя минимумы", () => {
    const plan = planCampaignBudget(input);
    expect(plan.days).toBe(7);
    expect(plan.allocations).toEqual([{ channel: "search", netKopecks: 53000n, grossKopecks: 53000n }, { channel: "network", netKopecks: 47000n, grossKopecks: 47000n }]);
    expect(plan.unallocatedKopecks).toBe(0n);
  });
  it("не дробит небольшой бюджет на две неработающие кампании", () => {
    const plan = planCampaignBudget({ ...input, limitKopecks: 60000n });
    expect(plan.allocations).toEqual([{ channel: "search", netKopecks: 60000n, grossKopecks: 60000n }]);
  });
  it("требует сумму с начислениями, а не только чистый минимум площадки", () => {
    expect(() => planCampaignBudget({ ...input, limitKopecks: 42699n, taxBasisPoints: 2200 })).toThrow();
    const plan = planCampaignBudget({ ...input, limitKopecks: 42700n, taxBasisPoints: 2200 });
    expect(plan.allocations).toEqual([{ channel: "search", netKopecks: 35000n, grossKopecks: 42700n }]);
  });
  it("не теряет копейки из-за налога и независимого округления частей", () => {
    for (const days of [1, 7, 90]) for (const rate of [0, 1, 500, 2000, 2200, 10000]) for (let remainder = 0; remainder < 101; remainder++) {
      const minimumNet = BigInt(Math.max(30000, days * 5000));
      const limit = 2n * grossAmount(minimumNet, rate) + BigInt(remainder);
      const ends = new Date(Date.UTC(2030, 0, days)).toISOString().slice(0, 10);
      const plan = planCampaignBudget({ ...input, endsOn: ends, limitKopecks: limit, taxBasisPoints: rate });
      expect(plan.allocations).toHaveLength(2);
      let reserved = 0n;
      for (const part of plan.allocations) {
        expect(part.netKopecks).toBeGreaterThanOrEqual(minimumNet);
        expect(part.grossKopecks).toBe(grossAmount(part.netKopecks, rate));
        reserved += part.grossKopecks;
      }
      expect(reserved).toBeLessThanOrEqual(limit);
      expect(reserved + plan.unallocatedKopecks).toBe(limit);
    }
  });
  it.each([
    { startsOn: "2029-12-31" }, { startsOn: "2029-12-30" }, { startsOn: "2030-02-30" },
    { endsOn: "2029-12-31" }, { endsOn: "2030-04-01" }, { today: "unknown" },
    { currency: "USD" }, { taxBasisPoints: undefined }, { taxBasisPoints: -1 }, { taxBasisPoints: 2000.5 },
    { limitKopecks: 0n }, { limitKopecks: -1n },
  ])("отказывает неверному периоду, валюте, неизвестной ставке или сумме", change => {
    expect(() => planCampaignBudget({ ...input, ...change } as typeof input)).toThrow();
  });
  it("принимает один полный день и корректный високосный день", () => {
    expect(planCampaignBudget({ ...input, startsOn: "2032-02-29", endsOn: "2032-02-29" }).days).toBe(1);
  });
  it("определяет сегодняшний день по часовому поясу кампании", () => {
    const now = new Date("2026-11-17T22:00:00Z");
    expect(todayInTimeZone("Asia/Yekaterinburg", now)).toBe("2026-11-18");
    expect(todayInTimeZone("UTC", now)).toBe("2026-11-17");
    expect(() => todayInTimeZone("Not/AZone", now)).toThrow();
  });
});
