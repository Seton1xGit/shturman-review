import { describe, expect, it } from "vitest";
import { parseCampaignStatistics, campaignStatisticsSummary } from "../src/lib/campaign-statistics";

const businessId = "4c3ab5af-82d9-41c3-9d2a-1a3b4d5e6f70";
const cycleId = "a2a6f4df-d0ae-46b1-9bd8-f040ad92a703";
const scope = { businessId, startsOn: "2026-11-01", endsOn: "2026-11-18" };
function ready() {
  return { statistics: { version: 1, businessId,
    period: { startsOn: scope.startsOn, endsOn: scope.endsOn, timeZone: "Europe/Moscow" },
    currency: "RUB", state: "ready", cycleId, nextCheckAt: null,
    reasons: [] as string[], canReleaseBudget: false,
    snapshot: { fetchedAt: "2026-11-18T02:58:02.000Z", includesVAT: true, includesSubscriptionDiscount: true,
      preliminary: true, totals: { impressions: "10", clicks: "2", costKopecks: "123" } },
  } };
}

describe("Проверенный формат расходов для экрана", () => {
  it("принимает готовый предварительный итог только нужного бизнеса и периода", () => {
    const value = parseCampaignStatistics(ready(), scope);
    expect(campaignStatisticsSummary(value)).toEqual({ expenses: "1,23 ₽", impressions: "10", clicks: "2",
      receivedAt: "2026-11-18T02:58:02.000Z", previousSnapshot: false });
    expect(value.canReleaseBudget).toBe(false);
  });

  it("сохраняет точность денег и счётчиков за пределом безопасного числа JavaScript", () => {
    const body = ready();
    body.statistics.snapshot.totals = { impressions: "9223372036854775807", clicks: "9007199254740993", costKopecks: "9007199254740993" };
    const summary = campaignStatisticsSummary(parseCampaignStatistics(body, scope));
    expect(summary.expenses!.replace(/\s/g, " ")).toBe("90 071 992 547 409,93 ₽");
    expect(summary.clicks!.replace(/\s/g, " ")).toBe("9 007 199 254 740 993");
    expect(summary.impressions!.replace(/\s/g, " ")).toBe("9 223 372 036 854 775 807");
  });

  it("отличает настоящий нулевой снимок от отсутствия данных", () => {
    const body = ready();
    body.statistics.snapshot.totals = { impressions: "0", clicks: "0", costKopecks: "0" };
    expect(campaignStatisticsSummary(parseCampaignStatistics(body, scope))).toMatchObject({ expenses: "0 ₽", clicks: "0", impressions: "0", previousSnapshot: false });
    const empty = { statistics: { ...body.statistics, state: "idle", snapshot: null, cycleId: null } };
    expect(campaignStatisticsSummary(parseCampaignStatistics(empty, scope))).toEqual({ expenses: null, clicks: null, impressions: null, receivedAt: null, previousSnapshot: false });
  });

  it.each(["idle", "no_campaigns"])("не добавляет нули состоянию %s", state => {
    const body = ready();
    const value = parseCampaignStatistics({ statistics: { ...body.statistics, state, cycleId: null, snapshot: null } }, scope);
    expect(campaignStatisticsSummary(value).expenses).toBeNull();
  });

  it("сохраняет предыдущий итог при ожидании, но не объявляет его новым", () => {
    const body = ready();
    body.statistics.state = "pending";
    const pending = { statistics: { ...body.statistics, nextCheckAt: "2026-11-18T02:59:02.000Z" } };
    expect(campaignStatisticsSummary(parseCampaignStatistics(pending, scope))).toMatchObject({ expenses: "1,23 ₽", previousSnapshot: true });
    pending.statistics.reasons = ["provider_error"];
    expect(parseCampaignStatistics(pending, scope).state).toBe("pending");
  });

  it("не придумывает расходы для первого ожидания", () => {
    const body = ready();
    const pending = { statistics: { ...body.statistics, state: "pending", snapshot: null, nextCheckAt: "2026-11-18T02:59:02.000Z" } };
    expect(campaignStatisticsSummary(parseCampaignStatistics(pending, scope)).expenses).toBeNull();
  });

  it.each(["provider_error", "report_expired"])("сохраняет прошлый итог при ошибке %s", reason => {
    const body = ready();
    body.statistics.state = "failed"; body.statistics.reasons = [reason];
    expect(campaignStatisticsSummary(parseCampaignStatistics(body, scope))).toMatchObject({ expenses: "1,23 ₽", previousSnapshot: true });
  });

  it.each(["direct_disconnected", "direct_expired", "invalid_connection", "unsupported_currency", "unresolved_campaigns", "different_account", "inventory_limit"])("блокировка %s не содержит денежного итога", reason => {
    const body = ready();
    const blocked = { statistics: { ...body.statistics, state: "blocked", cycleId: null, snapshot: null, reasons: [reason] } };
    expect(campaignStatisticsSummary(parseCampaignStatistics(blocked, scope)).expenses).toBeNull();
  });

  it.each([
    { change: { businessId: "a2a6f4df-d0ae-46b1-9bd8-f040ad92a703" } },
    { change: { startsOn: "2026-11-02" } },
    { change: { endsOn: "2026-11-17" } },
  ])("не принимает ответ для другого выбранного контекста: %j", ({ change }) => {
    expect(() => parseCampaignStatistics(ready(), { ...scope, ...change })).toThrow("Бизнес или период статистики изменился.");
  });

  it.each([null, undefined, {}, { statistics: null }, { statistics: {} }].map(value => ({ value })))("отвергает неполный ответ: %j", ({ value }) => {
    expect(() => parseCampaignStatistics(value, scope)).toThrow("Сервис вернул неполную статистику.");
  });

  it.each(["-1", "01", "1.0", "1e2", " 1", "1\n", "9223372036854775808", "", 1, null].map(value => ({ value })))("не принимает повреждённые денежные строки: %j", ({ value }) => {
    const body = ready();
    const invalid = { statistics: { ...body.statistics, snapshot: { ...body.statistics.snapshot, totals: { ...body.statistics.snapshot.totals, costKopecks: value } } } };
    expect(() => parseCampaignStatistics(invalid, scope)).toThrow("Сервис вернул неполную статистику.");
  });

  it.each([
    { change: { snapshot: null } }, { change: { cycleId: null } },
    { change: { reasons: ["provider_error"] } }, { change: { nextCheckAt: "2026-11-18T03:00:00.000Z" } },
    { change: { currency: "USD" } }, { change: { canReleaseBudget: true } },
    { change: { version: 2 } }, { change: { unknownField: true } },
  ])("отвергает противоречивую готовую статистику: %j", ({ change }) => {
    const body = ready();
    expect(() => parseCampaignStatistics({ statistics: { ...body.statistics, ...change } }, scope)).toThrow("Сервис вернул неполную статистику.");
  });

  it.each([
    { change: { includesVAT: false } }, { change: { includesSubscriptionDiscount: false } },
    { change: { preliminary: false } }, { change: { fetchedAt: "yesterday" } },
    { change: { totals: { impressions: "10", clicks: "2" } } },
  ])("не теряет признаки качества и точность снимка: %j", ({ change }) => {
    const body = ready();
    expect(() => parseCampaignStatistics({ statistics: { ...body.statistics, snapshot: { ...body.statistics.snapshot, ...change } } }, scope)).toThrow("Сервис вернул неполную статистику.");
  });

  it.each([
    { startsOn: "2026-11-19", endsOn: "2026-11-18", timeZone: "Europe/Moscow" },
    { startsOn: "2026-01-01", endsOn: "2026-11-18", timeZone: "Europe/Moscow" },
    { startsOn: "2026-02-30", endsOn: "2026-11-18", timeZone: "Europe/Moscow" },
    { ...scope, timeZone: "Asia/Yekaterinburg" },
  ])("отвергает неверный период: %j", period => {
    const body = ready();
    expect(() => parseCampaignStatistics({ statistics: { ...body.statistics, period } }, scope)).toThrow("Сервис вернул неполную статистику.");
  });
});
