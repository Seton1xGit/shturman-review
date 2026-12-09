import { createHash } from "node:crypto";
import { z } from "zod";
import { DomainError } from "../errors";
import { planIncrease } from "../budgeting/money";
import { todayInTimeZone } from "../campaigns/budget-plan";

const maximum = 9223372036854775807n;
const money = z.bigint().min(0n).max(maximum), positiveMoney = money.refine(n => n > 0n);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const directId = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(id => BigInt(id) <= maximum);
const scopeSchema = z.object({ ownerId: z.string().min(1).max(255), businessId: z.uuid(), campaignId: directId, budgetId: z.uuid(), clientId: directId, connectionId: z.uuid(), connectionVersion: z.union([z.uuid(), z.string().regex(/^[1-9][0-9]{0,18}$/)]) }).strict();
const interval = z.object({ startsOn: z.iso.date(), endsOn: z.iso.date() }).strict().refine(p => p.startsOn <= p.endsOn);
const evidenceSchema = z.object({
  identity: scopeSchema,
  snapshot: z.object({ id: z.uuid(), sourceHash: hash, asOf: z.iso.datetime(), validUntil: z.iso.datetime() }).strict(),
  period: z.object({ id: z.uuid(), startsOn: z.iso.date(), endsOn: z.iso.date(), timeZone: z.string().min(1).max(100) }).strict().refine(p => p.startsOn <= p.endsOn),
  analysis: interval,
  campaign: z.object({ state: z.enum(["running", "paused", "ended", "draft"]), grossLimitKopecks: positiveMoney,
    minimumGrossKopecks: positiveMoney, maximumGrossKopecks: positiveMoney, stepKopecks: positiveMoney }).strict(),
  money: z.object({ limit: positiveMoney, reserved: money, settled: money,
    expenses: z.enum(["complete", "waiting", "stale"]), cumulativeGrossSpend: money.nullable(), cohortGrossSpend: money.nullable(),
    expenseSnapshotId: z.uuid().nullable(), charges: z.enum(["verified", "unknown"]), externalLimits: z.enum(["verified", "unknown"]),
    admission: z.object({ state: z.enum(["verified", "missing", "stale"]), id: z.uuid().nullable(), sourceHash: hash.nullable(), expiresAt: z.iso.datetime().nullable() }).strict(),
  }).strict(),
  customers: z.object({ status: z.enum(["complete", "waiting", "stale"]), snapshotId: z.uuid().nullable(),
    newPaid: z.number().int().min(0).max(1000000).nullable(), maturity: z.enum(["ready", "waiting", "unverified"]), learningComplete: z.boolean() }).strict(),
  settings: z.object({ maximumAcquisitionKopecks: positiveMoney.nullable(), trialCeilingKopecks: positiveMoney.nullable(), trialConsentId: z.uuid().nullable() }).strict(),
  history: z.object({ lastEffectPeriodId: z.uuid().nullable(), activeOperationId: z.uuid().nullable(), activeExperimentId: z.uuid().nullable() }).strict(),
}).strict();

export type OptimizationScope = z.infer<typeof scopeSchema>;
export type OptimizationEvidence = z.infer<typeof evidenceSchema>;
export type OptimizationReason = "scope_mismatch" | "snapshot_not_current" | "campaign_not_running" | "budget_period_not_active" |
  "budget_exhausted" | "ledger_inconsistent" | "financial_admission_missing" | "expenses_incomplete" | "trial_limit_reached" |
  "customers_incomplete" | "analysis_not_ready" | "operation_pending" | "period_cooldown" | "too_few_customers" |
  "acquisition_target_missing" | "above_target" | "below_target" | "borderline" | "no_free_budget" | "below_minimum_step" |
  "external_limits_inconsistent" | "experiment_running";
export type OptimizationProposal = Readonly<{
  policy: "economic-policy-v1"; key: string; identity: OptimizationScope; snapshotId: string | null; evaluatedAt: string;
  kind: "wait" | "attention" | "pause_budget" | "pause_trial" | "pause_inefficient" | "increase" | "experiment";
  reason: OptimizationReason; extraGrossKopecks: bigint; proposedGrossLimitKopecks: bigint | null;
  expenseSnapshotId: string | null; customerSnapshotId: string | null; canSpend: false; dispatchAllowed: false;
}>;

/** Internal deterministic proposal only. No DB, API calls or financial authorization.
 * A future evidence adapter must authenticate the underlying facts; this parser cannot do that.
 */
export function proposeOptimization(expected: OptimizationScope, input: unknown, now: Date): OptimizationProposal {
  const parsedScope = scopeSchema.safeParse(expected), parsed = evidenceSchema.safeParse(input);
  if (!parsedScope.success || !parsed.success || !Number.isFinite(now.getTime())) throw new DomainError("Не удалось проверить исходные данные решения.", 400);
  const scope = parsedScope.data, e = parsed.data;
  const sameScope = Object.entries(scope).every(([key, value]) => e.identity[key as keyof OptimizationScope] === value);
  const today = todayInTimeZone(e.period.timeZone, now), timestamp = now.getTime();
  const result = (kind: OptimizationProposal["kind"], reason: OptimizationReason, extra = 0n, proposed: bigint | null = null): OptimizationProposal => {
    const basis = sameScope ? e : null;
    const key = createHash("sha256").update(JSON.stringify(["economic-policy-v1", scope, basis, kind, reason, extra.toString(), proposed?.toString() ?? null],
      (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value)).digest("hex");
    return { policy: "economic-policy-v1", key, identity: { ...scope }, snapshotId: sameScope ? e.snapshot.id : null, evaluatedAt: now.toISOString(),
      kind, reason, extraGrossKopecks: extra, proposedGrossLimitKopecks: proposed,
      expenseSnapshotId: sameScope ? e.money.expenseSnapshotId : null, customerSnapshotId: sameScope ? e.customers.snapshotId : null, canSpend: false, dispatchAllowed: false };
  };
  if (!sameScope) return result("attention", "scope_mismatch");
  const asOf = Date.parse(e.snapshot.asOf), validUntil = Date.parse(e.snapshot.validUntil);
  if (asOf > timestamp || validUntil <= timestamp || validUntil <= asOf || validUntil - asOf > 3600000) return result("wait", "snapshot_not_current");
  if (e.campaign.state !== "running") return result("wait", "campaign_not_running");
  if (e.period.startsOn > today || e.period.endsOn < today) return result("pause_budget", "budget_period_not_active");
  // Emergency spend containment must not depend on conversions, learning or growth permission.
  if (e.money.settled >= e.money.limit || (e.money.expenses === "complete" && e.money.charges === "verified" && e.money.expenseSnapshotId &&
    e.money.cumulativeGrossSpend !== null && e.money.cumulativeGrossSpend >= e.money.limit)) return result("pause_budget", "budget_exhausted");
  if (e.money.reserved + e.money.settled > e.money.limit) return result("attention", "ledger_inconsistent");
  const a = e.money.admission;
  if (a.state !== "verified" || !a.id || a.sourceHash !== e.snapshot.sourceHash || !a.expiresAt || Date.parse(a.expiresAt) <= timestamp ||
    e.money.charges !== "verified" || e.money.externalLimits !== "verified") return result("wait", "financial_admission_missing");
  if (e.money.expenses !== "complete" || !e.money.expenseSnapshotId || e.money.cumulativeGrossSpend === null || e.money.cohortGrossSpend === null ||
    e.money.cohortGrossSpend > e.money.cumulativeGrossSpend) return result("wait", "expenses_incomplete");
  if (e.money.cumulativeGrossSpend > e.money.settled + e.money.reserved) return result("attention", "ledger_inconsistent");
  const confirmedCustomers = e.customers.status === "complete" && !!e.customers.snapshotId && e.customers.newPaid !== null && e.customers.maturity === "ready";
  if ((!confirmedCustomers || e.customers.newPaid! < 10) && e.settings.trialConsentId && e.settings.trialCeilingKopecks !== null &&
    e.money.cumulativeGrossSpend >= e.settings.trialCeilingKopecks) return result("pause_trial", "trial_limit_reached");
  if (!confirmedCustomers) return result("wait", "customers_incomplete");
  if (e.analysis.startsOn < e.period.startsOn || e.analysis.endsOn > e.period.endsOn || e.analysis.endsOn >= today || !e.customers.learningComplete) return result("wait", "analysis_not_ready");
  if (e.history.activeOperationId) return result("wait", "operation_pending");
  if (e.history.activeExperimentId) return result("wait", "experiment_running");
  if (e.history.lastEffectPeriodId === e.period.id) return result("wait", "period_cooldown");
  const count = e.customers.newPaid!;
  if (count < 10) return result("wait", "too_few_customers");
  const target = e.settings.maximumAcquisitionKopecks;
  if (target === null) return result("wait", "acquisition_target_missing");
  const cost = e.money.cohortGrossSpend, benchmark = target * BigInt(count);
  if (cost * 100n > benchmark * 120n) return result("pause_inefficient", "above_target");
  if (cost * 100n < benchmark * 80n) {
    const c = e.campaign, free = e.money.limit - e.money.reserved - e.money.settled;
    if (c.minimumGrossKopecks > c.maximumGrossKopecks || c.grossLimitKopecks < c.minimumGrossKopecks || c.grossLimitKopecks > c.maximumGrossKopecks ||
      c.grossLimitKopecks > e.money.reserved + e.money.settled || c.grossLimitKopecks % c.stepKopecks !== 0n) return result("attention", "external_limits_inconsistent");
    if (free === 0n) return result("wait", "no_free_budget");
    const bounds = [c.grossLimitKopecks / 10n, free, c.maximumGrossKopecks - c.grossLimitKopecks];
    const raw = bounds.reduce((a, b) => a < b ? a : b), extra = raw / c.stepKopecks * c.stepKopecks;
    if (extra === 0n) return result("wait", "below_minimum_step");
    planIncrease({ limit: e.money.limit, reserved: e.money.reserved, settled: e.money.settled }, extra);
    return result("increase", "below_target", extra, c.grossLimitKopecks + extra);
  }
  return result("experiment", "borderline");
}
