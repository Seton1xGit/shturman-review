import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { proposeOptimization, type OptimizationEvidence } from "../src/server/optimization/decisions";

const now = new Date("2026-12-03T09:00:00.000Z");
afterEach(() => { vi.unstubAllGlobals(); });
function fixture(): OptimizationEvidence {
  return {
    identity: { ownerId: "fixture-owner", businessId: randomUUID(), campaignId: "9007199254740993", budgetId: randomUUID(), clientId: "123", connectionId: randomUUID(), connectionVersion: "1" },
    snapshot: { id: randomUUID(), sourceHash: "a".repeat(64), asOf: "2026-12-03T08:59:00.000Z", validUntil: "2026-12-03T09:14:00.000Z" },
    period: { id: randomUUID(), startsOn: "2026-11-20", endsOn: "2026-12-10", timeZone: "Europe/Moscow" },
    analysis: { startsOn: "2026-11-20", endsOn: "2026-12-02" },
    campaign: { state: "running", grossLimitKopecks: 600000n, minimumGrossKopecks: 30000n, maximumGrossKopecks: 2000000n, stepKopecks: 1n },
    money: { limit: 2000000n, reserved: 1000000n, settled: 500000n, expenses: "complete", cumulativeGrossSpend: 500000n, cohortGrossSpend: 500000n,
      expenseSnapshotId: randomUUID(), charges: "verified", externalLimits: "verified", admission: { state: "verified", id: randomUUID(), sourceHash: "a".repeat(64), expiresAt: "2026-12-03T10:00:00.000Z" } },
    customers: { status: "complete", snapshotId: randomUUID(), newPaid: 10, maturity: "ready", learningComplete: true },
    settings: { maximumAcquisitionKopecks: 50000n, trialCeilingKopecks: null, trialConsentId: null },
    history: { lastEffectPeriodId: null, activeOperationId: null, activeExperimentId: null },
  };
}
it("принимает настоящий UUID версии подключения, сохраняя проверку области", () => {
  const e = fixture(); e.identity.connectionVersion = randomUUID();
  expect(proposeOptimization(e.identity, e, now)).toMatchObject({ kind: "experiment", reason: "borderline" });
  expect(proposeOptimization({ ...e.identity, connectionVersion: randomUUID() }, e, now)).toMatchObject({ kind: "attention", reason: "scope_mismatch" });
});
const decide = (e: OptimizationEvidence) => proposeOptimization(e.identity, e, now);

it.each([
  { cost: 399999n, kind: "increase", reason: "below_target" },
  { cost: 400000n, kind: "experiment", reason: "borderline" },
  { cost: 500000n, kind: "experiment", reason: "borderline" },
  { cost: 600000n, kind: "experiment", reason: "borderline" },
  { cost: 600001n, kind: "pause_inefficient", reason: "above_target" },
])("точная экономическая граница $cost даёт $kind", ({ cost, kind, reason }) => {
  const e = fixture(); e.money.cohortGrossSpend = cost; e.money.cumulativeGrossSpend = cost;
  const result = decide(e);
  expect(result).toMatchObject({ kind, reason, canSpend: false, dispatchAllowed: false });
  expect(result.identity.campaignId).toBe("9007199254740993");
});

it.each([{ count: 0 }, { count: 9 }])("$count подтверждённых клиентов не дают экономического вывода", ({ count }) => {
  const e = fixture(); e.customers.newPaid = count;
  expect(decide(e)).toMatchObject({ kind: "wait", reason: "too_few_customers", proposedGrossLimitKopecks: null });
});

it.each([
  { issue: "expense_waiting", reason: "expenses_incomplete" },
  { issue: "expense_unknown", reason: "expenses_incomplete" },
  { issue: "expense_ref", reason: "expenses_incomplete" },
  { issue: "customer_waiting", reason: "customers_incomplete" },
  { issue: "customer_stale", reason: "customers_incomplete" },
  { issue: "customer_unknown", reason: "customers_incomplete" },
  { issue: "customer_ref", reason: "customers_incomplete" },
  { issue: "maturity", reason: "customers_incomplete" },
  { issue: "learning", reason: "analysis_not_ready" },
  { issue: "today", reason: "analysis_not_ready" },
  { issue: "other_period", reason: "analysis_not_ready" },
])("неполные данные $issue не становятся нулём или победой", ({ issue, reason }) => {
  const e = fixture(); e.money.cohortGrossSpend = 1n;
  if (issue === "expense_waiting") e.money.expenses = "waiting";
  if (issue === "expense_unknown") e.money.cumulativeGrossSpend = null;
  if (issue === "expense_ref") e.money.expenseSnapshotId = null;
  if (issue === "customer_waiting") e.customers.status = "waiting";
  if (issue === "customer_stale") e.customers.status = "stale";
  if (issue === "customer_unknown") e.customers.newPaid = null;
  if (issue === "customer_ref") e.customers.snapshotId = null;
  if (issue === "maturity") e.customers.maturity = "waiting";
  if (issue === "learning") e.customers.learningComplete = false;
  if (issue === "today") e.analysis.endsOn = "2026-12-03";
  if (issue === "other_period") e.analysis.startsOn = "2026-11-19";
  expect(decide(e)).toMatchObject({ kind: "wait", reason, extraGrossKopecks: 0n });
});

it.each([{ issue: "state" }, { issue: "id" }, { issue: "hash" }, { issue: "expiry" }, { issue: "charges" }, { issue: "limits" }])("допуск $issue не позволяет экономическое изменение", ({ issue }) => {
  const e = fixture(); e.money.cohortGrossSpend = 1n;
  if (issue === "state") e.money.admission.state = "missing";
  if (issue === "id") e.money.admission.id = null;
  if (issue === "hash") e.money.admission.sourceHash = "b".repeat(64);
  if (issue === "expiry") e.money.admission.expiresAt = now.toISOString();
  if (issue === "charges") e.money.charges = "unknown";
  if (issue === "limits") e.money.externalLimits = "unknown";
  expect(decide(e)).toMatchObject({ kind: "wait", reason: "financial_admission_missing" });
});

it("бюджетная остановка не зависит от сломанной аналитики, согласия на рост или ожидания другого изменения", () => {
  const e = fixture(); e.money.settled = e.money.limit; e.money.admission.state = "missing"; e.money.expenses = "waiting";
  e.customers.status = "stale"; e.customers.newPaid = null; e.customers.learningComplete = false; e.history.activeOperationId = randomUUID();
  expect(decide(e)).toMatchObject({ kind: "pause_budget", reason: "budget_exhausted", canSpend: false, dispatchAllowed: false });
});

it("полный подтверждённый расход тоже останавливает по бюджету, а не по эффективности", () => {
  const e = fixture(); e.money.cumulativeGrossSpend = e.money.limit; e.customers.maturity = "unverified";
  expect(decide(e)).toMatchObject({ kind: "pause_budget", reason: "budget_exhausted" });
});

it("неизвестный расход и заблокированный резерв не превращаются в свободные деньги", () => {
  const e = fixture(); e.money.cohortGrossSpend = 1n; e.money.reserved = 1500000n;
  expect(decide(e)).toMatchObject({ kind: "wait", reason: "no_free_budget" });
  e.money.reserved++;
  expect(decide(e)).toMatchObject({ kind: "attention", reason: "ledger_inconsistent" });
});

it.each([{ free: 500000n, maximum: 2000000n, extra: 60000n }, { free: 12000n, maximum: 2000000n, extra: 12000n }, { free: 500000n, maximum: 625000n, extra: 25000n }])("рост ограничен старым лимитом, остатком и площадкой: $extra", ({ free, maximum, extra }) => {
  const e = fixture(); e.money.cohortGrossSpend = 1n; e.money.reserved = e.money.limit - e.money.settled - free;
  e.campaign.maximumGrossKopecks = maximum;
  expect(decide(e)).toMatchObject({ kind: "increase", extraGrossKopecks: extra, proposedGrossLimitKopecks: 600000n + extra });
  expect(e.money.reserved + e.money.settled + extra).toBeLessThanOrEqual(e.money.limit);
});

it("сумма округляется только вниз, а слишком малый шаг не добавляет денег", () => {
  const e = fixture(); e.money.cohortGrossSpend = 1n; e.campaign.stepKopecks = 5000n; e.campaign.maximumGrossKopecks = 622999n;
  expect(decide(e)).toMatchObject({ kind: "increase", extraGrossKopecks: 20000n, proposedGrossLimitKopecks: 620000n });
  e.campaign.maximumGrossKopecks = 604999n;
  expect(decide(e)).toMatchObject({ kind: "wait", reason: "below_minimum_step" });
});

it("перепутанные внешние пределы не допускают увеличение", () => {
  const e = fixture(); e.money.cohortGrossSpend = 1n; e.campaign.minimumGrossKopecks = 2100000n;
  expect(decide(e)).toMatchObject({ kind: "attention", reason: "external_limits_inconsistent" });
});

it("без выбранного владельцем ориентира цена клиента не угадывается", () => {
  const e = fixture(); e.settings.maximumAcquisitionKopecks = null;
  expect(decide(e)).toMatchObject({ kind: "wait", reason: "acquisition_target_missing" });
});

it("согласованный пробный предел останавливает ожидание без ложного вывода о нуле клиентов", () => {
  const e = fixture(); e.customers.status = "waiting"; e.customers.newPaid = null;
  e.settings.trialCeilingKopecks = 500000n; e.settings.trialConsentId = randomUUID();
  expect(decide(e)).toMatchObject({ kind: "pause_trial", reason: "trial_limit_reached" });
  e.settings.trialConsentId = null;
  expect(decide(e)).toMatchObject({ kind: "wait", reason: "customers_incomplete" });
});

it.each([{ issue: "operation", reason: "operation_pending" }, { issue: "period", reason: "period_cooldown" }, { issue: "experiment", reason: "experiment_running" }])("не создаёт конкурирующее действие: $issue", ({ issue, reason }) => {
  const e = fixture(); e.money.cohortGrossSpend = 1n;
  if (issue === "operation") e.history.activeOperationId = randomUUID();
  if (issue === "period") e.history.lastEffectPeriodId = e.period.id;
  if (issue === "experiment") e.history.activeExperimentId = randomUUID();
  expect(decide(e)).toMatchObject({ kind: "wait", reason });
});

it.each([{ issue: "expired" }, { issue: "future" }, { issue: "long_validity" }])("старый или неверный по времени снимок $issue не разрешает действие", ({ issue }) => {
  const e = fixture();
  if (issue === "expired") e.snapshot.validUntil = now.toISOString();
  if (issue === "future") e.snapshot.asOf = "2026-12-03T09:01:00.000Z";
  if (issue === "long_validity") e.snapshot.validUntil = "2026-12-03T11:00:00.000Z";
  expect(decide(e)).toMatchObject({ kind: "wait", reason: "snapshot_not_current" });
});

it("работающая кампания вне согласованного периода требует остановки, а остановленная не возобновляется", () => {
  const e = fixture(); e.period.endsOn = "2026-12-02";
  expect(decide(e)).toMatchObject({ kind: "pause_budget", reason: "budget_period_not_active" });
  e.campaign.state = "paused";
  expect(decide(e)).toMatchObject({ kind: "wait", reason: "campaign_not_running" });
});

it.each(["ownerId", "businessId", "campaignId", "budgetId", "clientId", "connectionId", "connectionVersion"] as const)("чужая привязка %s не попадает в предложение", field => {
  const e = fixture(), expected = { ...e.identity };
  e.identity[field] = field === "ownerId" ? "foreign-owner" : field === "campaignId" || field === "clientId" || field === "connectionVersion" ? "2" : randomUUID();
  expect(proposeOptimization(expected, e, now)).toMatchObject({ kind: "attention", reason: "scope_mismatch", identity: expected, snapshotId: null, expenseSnapshotId: null, customerSnapshotId: null });
});

it("точность сохраняется выше предела JavaScript number и все промежуточные расчёты целые", () => {
  const e = fixture(); e.money.limit = 9223372036854775807n; e.money.reserved = 9007199254740993000n; e.money.settled = 0n;
  e.campaign.grossLimitKopecks = 9007199254740993000n; e.campaign.maximumGrossKopecks = e.money.limit;
  e.money.cohortGrossSpend = 9007199254740993n; e.money.cumulativeGrossSpend = e.money.cohortGrossSpend;
  e.settings.maximumAcquisitionKopecks = 1125899906842625n;
  const proposal = decide(e);
  expect(proposal).toMatchObject({ kind: "increase", extraGrossKopecks: 216172782113782807n, proposedGrossLimitKopecks: 9223372036854775807n });
});

it("один и тот же снимок имеет устойчивый ключ, не меняет вход и не обращается к сети", () => {
  const e = fixture(), before = structuredClone(e), fetcher = vi.fn(() => { throw Error("No network allowed"); }); vi.stubGlobal("fetch", fetcher);
  const first = decide(e), again = proposeOptimization(e.identity, e, new Date(now.getTime() + 1000));
  expect(first.key).toBe(again.key); expect(first.key).toMatch(/^[a-f0-9]{64}$/); expect(e).toEqual(before); expect(fetcher).not.toHaveBeenCalled();
  e.money.cohortGrossSpend!++;
  expect(decide(e).key).not.toBe(first.key);
});

it.each([{ invalid: null }, { invalid: {} }, { invalid: { arbitrary: true } }])("повреждённый вход отвергается", ({ invalid }) => {
  expect(() => proposeOptimization(fixture().identity, invalid, now)).toThrow("исходные данные");
});

it.each([{ total: 1500000n, kind: "increase", reason: "below_target" }, { total: 1500001n, kind: "attention", reason: "ledger_inconsistent" }])
  ("расход всего бюджета $total сверяется с удержанными деньгами до увеличения кампании", ({ total, kind, reason }) => {
    const e = fixture(); e.money.cumulativeGrossSpend = total; e.money.cohortGrossSpend = 1n;
    expect(decide(e)).toMatchObject({ kind, reason });
  });

it.each(["negative_money", "money_number", "money_overflow", "zero_step", "fractional_customers", "negative_customers", "rounded_id", "leading_zero_id", "impossible_day", "invalid_time_zone"])
  ("не принимает повреждённое поле %s", issue => {
    const e = fixture(); let invalid: unknown = e;
    if (issue === "negative_money") invalid = { ...e, money: { ...e.money, limit: -1n } };
    if (issue === "money_number") invalid = { ...e, money: { ...e.money, limit: 2000000 } };
    if (issue === "money_overflow") invalid = { ...e, money: { ...e.money, limit: 9223372036854775808n } };
    if (issue === "zero_step") invalid = { ...e, campaign: { ...e.campaign, stepKopecks: 0n } };
    if (issue === "fractional_customers") invalid = { ...e, customers: { ...e.customers, newPaid: 10.5 } };
    if (issue === "negative_customers") invalid = { ...e, customers: { ...e.customers, newPaid: -1 } };
    if (issue === "rounded_id") invalid = { ...e, identity: { ...e.identity, campaignId: 9007199254740992 } };
    if (issue === "leading_zero_id") invalid = { ...e, identity: { ...e.identity, campaignId: "01" } };
    if (issue === "impossible_day") invalid = { ...e, analysis: { ...e.analysis, startsOn: "2026-02-31" } };
    if (issue === "invalid_time_zone") invalid = { ...e, period: { ...e.period, timeZone: "not/a/timezone" } };
    expect(() => proposeOptimization(e.identity, invalid, now)).toThrow();
  });
