import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { DomainError } from "../errors";
import type { DirectConfiguration } from "../connections/direct";
import { CampaignControlOperations } from "../campaigns/control-operations";
import { assessControlBudget, grossLiabilityKopecks } from "../campaigns/control-financial-admission";
import { BusinessAcquisitionSettings } from "../businesses/acquisition-settings";
import { DirectStatisticsScope } from "../statistics/direct-scope";
import { economicCohortWindow, economicCohortPolicy } from "./cohort-policy";
import { CohortCustomers } from "./customers";
import { OptimizationReports } from "./reports";
import type { OptimizationEvidence } from "./decisions";

const input = z.object({ executionId: z.uuid(), campaignId: z.number().int().positive().safe(), snapshotId: z.uuid(),
  ignoreDecisionId: z.uuid().optional(), ignoreControlId: z.uuid().optional() }).strict();
export type EvidenceInput = z.infer<typeof input>;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value, (_key, v: unknown) => typeof v === "bigint" ? v.toString() : v)).digest("hex");
export class OptimizationEvidenceBuilder {
  private readonly controls: CampaignControlOperations;
  private readonly settings: BusinessAcquisitionSettings;
  private readonly scope: DirectStatisticsScope;
  private readonly customers: CohortCustomers | null;
  private readonly reports: OptimizationReports;
  constructor(pool: Pool, private readonly config: DirectConfiguration | null, private readonly fetcher: typeof fetch = fetch) {
    this.controls = new CampaignControlOperations(pool); this.settings = new BusinessAcquisitionSettings(pool); this.scope = new DirectStatisticsScope(pool);
    this.customers = config ? new CohortCustomers(pool, config.encryptionKey) : null;
    this.reports = new OptimizationReports(pool, config, fetcher);
  }
  async buildWithin(db: PoolClient, owner: string, value: unknown, reportIds: { totalId: string; cohortId: string }) {
    const request = input.parse(value); z.object({ totalId: z.uuid(), cohortId: z.uuid() }).strict().parse(reportIds);
    const current = await this.controls.inspectWithin(db, owner, { executionId: request.executionId, campaignId: request.campaignId });
    const source = current.source.current, now = (await db.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
    const wait = (reason: string, message: string, state: "waiting" | "attention" = "waiting") => ({ state, reason, message,
      businessId: source.businessId, planId: source.planId, sourceHash: hash([current.hash, reason]), at: now.toISOString() });
    if (!this.config || !this.customers) return wait("connection_missing", "Подключите действующий рекламный кабинет.");
    const period = { startsOn: source.startsOn, endsOn: source.endsOn, timeZone: source.timeZone };
    const window = economicCohortWindow(period, now);
    if (!window) return wait("cohort_window_not_ready", "Ждём завершения окна первых оплат. Короткого периода может не хватить для оценки эффективности.");
    const scope = await this.scope.readInTransaction(db, owner, source.businessId);
    if (scope.state !== "ready") return wait("campaign_source_changed", "Проверяем состав собственных кампаний.");
    const total = await this.reports.readWithin(db, owner, reportIds.totalId), cohort = await this.reports.readWithin(db, owner, reportIds.cohortId);
    if (total.planId !== source.planId || cohort.planId !== source.planId || total.purpose !== "total" || cohort.purpose !== "cohort" || cohort.campaignId !== String(request.campaignId)) throw new DomainError("Отчёт относится к другому рекламному периоду или варианту.", 409);
    if (total.state !== "ready" || cohort.state !== "ready" || !total.snapshot || !cohort.snapshot) return wait("expenses_incomplete", "Ждём полные отчёты расходов Яндекса.");
    const paid = await this.customers.readWithin(db, owner, { businessId: source.businessId, campaignId: String(request.campaignId),
      startsOn: window.startsOn, endsOn: window.endsOn, timeZone: window.timeZone, scopeHash: scope.sourceHash }, now);
    if (paid.state !== "ready" || paid.newPaid === null) return wait(paid.reason ?? "customers_incomplete", "Ждём подтверждения первых оплат и их связи с рекламой.");
    const settings = await this.settings.readWithin(db, owner, source.businessId);
    let money: Awaited<ReturnType<typeof assessControlBudget>>;
    try { money = await assessControlBudget(db, { ownerId: owner, planId: source.planId, executionId: request.executionId,
      campaignId: String(request.campaignId), connectionId: source.connectionId, connectionVersion: source.connectionVersion,
      clientId: source.clientId, phase: "manage", ignoreControlId: request.ignoreControlId }, current.source, this.config, this.fetcher); }
    catch (error) { if (error instanceof DomainError) return wait("financial_conditions", error.message); throw error; }
    const position = money.positions.find(p => p.campaignId === String(request.campaignId) && p.executionId === request.executionId);
    if (!position) throw new DomainError("Проверенная собственная кампания не найдена.", 409);
    // Reports already include VAT. Apply only the remaining upper multiplier of the verified contract.
    const grossReport = (cost: string) => (BigInt(cost) * BigInt(money.policy.grossMultiplierBasisPoints) + 12199n) / 12200n;
    const spent = grossReport(total.snapshot.totals.costKopecks), cohortSpent = grossReport(cohort.snapshot.totals.costKopecks);
    const liability = BigInt(money.totalLiabilityKopecks), limit = BigInt(source.limitKopecks);
    if (cohortSpent > spent || spent > liability && spent < limit) return wait("liability_inconsistent", "Расходы и сохранённые пределы не совпали. Увеличение бюджета запрещено.", "attention");
    const active = (await db.query<{ id: string }>(`SELECT id FROM campaign_control_operations WHERE owner_id=$1 AND execution_id=$2 AND campaign_id=$3
      AND state IN ('prepared','dispatch_possible','unknown','pending') AND ($4::uuid IS NULL OR id<>$4) ORDER BY created_at,id LIMIT 1`,
      [owner, request.executionId, request.campaignId, request.ignoreControlId ?? null])).rows[0];
    const previous = (await db.query<{ plan_id: string }>(`SELECT plan_id FROM optimization_decisions WHERE owner_id=$1 AND execution_id=$2 AND campaign_id=$3
      AND kind IN ('increase','pause_inefficient','pause_trial') AND state IN ('pending','applied','attention')
      AND ($4::uuid IS NULL OR id<>$4) ORDER BY created_at DESC,id DESC LIMIT 1`, [owner, request.executionId, request.campaignId, request.ignoreDecisionId ?? null])).rows[0];
    const experiment = (await db.query<{ id: string }>("SELECT id FROM advertising_experiment_plans WHERE owner_id=$1 AND business_id=$2 AND plan_id=$3 AND state='planned' ORDER BY created_at DESC,id DESC LIMIT 1", [owner, source.businessId, source.planId])).rows[0];
    const factsHash = hash([current.hash, scope.sourceHash, reportIds, paid.sourceHash, settings.versionId, money.policy, money.positions,
      spent, cohortSpent, active?.id ?? null, previous?.plan_id ?? null, experiment?.id ?? null, economicCohortPolicy]);
    const identity = { ownerId: owner, businessId: source.businessId, budgetId: source.planId, campaignId: String(request.campaignId),
      clientId: source.clientId, connectionId: source.connectionId, connectionVersion: source.connectionVersion };
    const body: OptimizationEvidence = { identity, snapshot: { id: request.snapshotId, sourceHash: factsHash, asOf: money.checkedAt, validUntil: money.expiresAt },
      period: { id: source.planId, ...period }, analysis: { startsOn: window.startsOn, endsOn: window.endsOn },
      campaign: { state: position.state === "ON" ? "running" : position.state === "ENDED" || position.state === "ARCHIVED" ? "ended" : "paused",
        grossLimitKopecks: grossLiabilityKopecks(BigInt(position.netLimitMicros), money.policy.grossMultiplierBasisPoints),
        minimumGrossKopecks: grossLiabilityKopecks(money.bounds.minimumNetKopecks * 10000n, money.policy.grossMultiplierBasisPoints),
        maximumGrossKopecks: grossLiabilityKopecks(money.bounds.maximumNetKopecks * 10000n, money.policy.grossMultiplierBasisPoints), stepKopecks: 1n },
      money: { limit, settled: spent, reserved: liability > spent ? liability - spent : 0n, expenses: "complete", cumulativeGrossSpend: spent, cohortGrossSpend: cohortSpent,
        expenseSnapshotId: total.id, charges: "verified", externalLimits: "verified",
        admission: { state: "verified", id: request.snapshotId, sourceHash: factsHash, expiresAt: money.expiresAt } },
      customers: { status: "complete", snapshotId: request.snapshotId, newPaid: paid.newPaid, maturity: "ready", learningComplete: true },
      settings: { maximumAcquisitionKopecks: settings.maximumAcquisitionKopecks === null ? null : BigInt(settings.maximumAcquisitionKopecks), trialCeilingKopecks: null, trialConsentId: null },
      history: { lastEffectPeriodId: previous?.plan_id ?? null, activeOperationId: active?.id ?? null, activeExperimentId: experiment?.id ?? null } };
    return { state: "ready" as const, body, sourceHash: factsHash, position, multiplierBasisPoints: money.policy.grossMultiplierBasisPoints,
      businessId: source.businessId, planId: source.planId, at: money.checkedAt, reportIds,
      provenance: { sourceSignature: current.hash, scopeHash: scope.sourceHash, customerSourceHash: paid.sourceHash, customerReferences: paid.references,
        acquisitionSettingId: settings.versionId, policy: money.policy, positions: money.positions, cohortPolicy: economicCohortPolicy } };
  }
}
