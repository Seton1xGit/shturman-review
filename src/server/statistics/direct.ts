import { isDeepStrictEqual } from "node:util";
import type { Pool } from "pg";
import { parseCampaignStatistics } from "../../lib/campaign-statistics";
import type { DirectConfiguration } from "../connections/direct";
import { verifiedDirectClient } from "../connections/direct-client";
import { DomainError } from "../errors";
import { DirectCostReport, validateDirectCostReportRequest } from "../integrations/direct-cost-report";
import { DirectError } from "../integrations/yandex-direct";
import { todayInTimeZone } from "../campaigns/budget-plan";
import { DirectStatisticsCycles, directStatisticsPeriodSchema } from "./direct-cycles";

type Claim = NonNullable<Awaited<ReturnType<DirectStatisticsCycles["claim"]>>>;
type Settlement = Parameters<DirectStatisticsCycles["settle"]>[3];

/** All upstream operations here are reads. Statistics never settle or release money. */
export class DirectStatisticsService {
  private readonly cycles: DirectStatisticsCycles;
  private scheduleCursor: string | null = null;
  constructor(private readonly pool: Pool, private readonly config: DirectConfiguration | null, private readonly fetcher: typeof fetch = fetch, private readonly now: () => Date = () => new Date()) {
    this.cycles = new DirectStatisticsCycles(pool, now);
  }

  async view(owner: string, input: unknown) {
    const period = directStatisticsPeriodSchema.parse(input);
    const { scope, latest, previousSnapshot } = await this.cycles.read(owner, period);
    const base = { version: 1, businessId: period.businessId, period: { startsOn: period.startsOn, endsOn: period.endsOn, timeZone: "Europe/Moscow" }, currency: "RUB", canReleaseBudget: false };
    if (scope.state !== "ready") {
      return parseCampaignStatistics({ statistics: { ...base, state: scope.state === "empty" ? "no_campaigns" : "blocked", cycleId: null, nextCheckAt: null, reasons: scope.reasons, snapshot: null } }, period);
    }
    if (!latest) return parseCampaignStatistics({ statistics: { ...base, state: "idle", cycleId: null, nextCheckAt: null, reasons: [], snapshot: null } }, period);
    const expired = latest.state === "pending" && latest.deadline_at <= this.now();
    const state = expired ? "failed" : latest.state;
    return parseCampaignStatistics({ statistics: {
      ...base, state, cycleId: latest.id, nextCheckAt: state === "pending" ? latest.next_check_at!.toISOString() : null,
      reasons: expired ? ["report_expired"] : latest.reason ? [latest.reason] : [],
      snapshot: state === "ready" ? latest.snapshot : previousSnapshot,
    } }, period);
  }

  async refresh(owner: string, input: unknown) {
    const period = directStatisticsPeriodSchema.parse(input);
    const current = await this.cycles.read(owner, period);
    if (current.scope.state === "ready") {
      if (!this.config) throw new DomainError("Подключение Директа ещё не настроено.", 503);
      await this.cycles.prepare(owner, period);
    }
    return this.view(owner, period);
  }

  private async finish(owner: string, claim: Claim, result: Settlement) {
    try { await this.cycles.settle(owner, claim.cycleId, claim.leaseId, result); }
    catch (error) {
      // Another source or handler now owns the result; never turn it into current data.
      if (!(error instanceof DomainError && [404, 409].includes(error.status))) throw error;
    }
  }

  async workNext() {
    const row = (await this.pool.query<{ owner_id: string; id: string }>(`SELECT owner_id,id FROM direct_statistics_cycles
      WHERE state='pending' AND (deadline_at<=$1 OR (next_check_at<=$1 AND (lease_until IS NULL OR lease_until<=$1)))
      ORDER BY created_at,id LIMIT 1`, [this.now()])).rows[0];
    if (!row) return false;
    const claim = await this.cycles.claim(row.owner_id, row.id);
    if (!claim) return true;
    let saved;
    try {
      saved = validateDirectCostReportRequest(claim.specification.report);
      const expected = { startsOn: claim.specification.startsOn, endsOn: claim.specification.endsOn, currency: claim.specification.currency, campaignIds: claim.specification.campaignIds };
      if (saved.cycleId !== claim.cycleId || !isDeepStrictEqual(saved.request, expected)) throw new DomainError("Сохранённый запрос не соответствует обновлению.");
    } catch {
      await this.finish(row.owner_id, claim, { state: "failed", reason: "provider_error" });
      return true;
    }
    try {
      const client = await verifiedDirectClient(this.pool, row.owner_id, claim.specification.connection, this.config, this.fetcher);
      const result = await new DirectCostReport(client, this.now).readSaved(saved);
      if (result.status === "pending") await this.finish(row.owner_id, claim, { state: "pending", retryAfterSeconds: result.retryAfterSeconds });
      else await this.finish(row.owner_id, claim, { state: "ready", snapshot: {
        fetchedAt: result.fetchedAt, includesVAT: true, includesSubscriptionDiscount: true, preliminary: true,
        totals: { impressions: result.totals.impressions, clicks: result.totals.clicks, costKopecks: result.totals.costKopecks },
      } });
    } catch (error) {
      const fatal = error instanceof DomainError || (error instanceof DirectError && [400, 401, 403, 404].includes(error.code ?? 0));
      await this.finish(row.owner_id, claim, fatal ? { state: "failed", reason: "provider_error" } : { state: "pending", retryAfterSeconds: 30, providerError: true });
    }
    return true;
  }

  async scheduleActiveBudgets() {
    if (!this.config) return 0;
    const now = this.now(), today = todayInTimeZone("Europe/Moscow", now);
    const candidates = (cursor: string | null) => this.pool.query<{ plan_id: string; owner_id: string; business_id: string; starts_on: string; ends_on: string }>(`SELECT p.id AS plan_id,p.owner_id,p.business_id,
      to_char(p.starts_on,'YYYY-MM-DD') starts_on,to_char(LEAST(p.ends_on,$1::date),'YYYY-MM-DD') ends_on
      FROM budget_plans p WHERE p.starts_on<=$1::date AND p.ends_on>=$1::date-3
      AND ($3::uuid IS NULL OR p.id>$3::uuid)
      AND NOT EXISTS (SELECT 1 FROM direct_statistics_cycles c WHERE c.owner_id=p.owner_id AND c.business_id=p.business_id
        AND c.starts_on=p.starts_on AND c.ends_on=LEAST(p.ends_on,$1::date)
        AND ((c.state='pending' AND c.deadline_at>$2) OR c.created_at>$2::timestamptz-interval '5 minutes'))
      ORDER BY p.id LIMIT 25`, [today, now, cursor]);
    let rows = (await candidates(this.scheduleCursor)).rows;
    if (!rows.length && this.scheduleCursor !== null) { this.scheduleCursor = null; rows = (await candidates(null)).rows; }
    let scheduled = 0;
    for (const row of rows) {
      this.scheduleCursor = row.plan_id;
      try {
        await this.cycles.prepare(row.owner_id, { businessId: row.business_id, startsOn: row.starts_on, endsOn: row.ends_on });
        scheduled++;
      } catch (error) { if (!(error instanceof DomainError)) throw error; }
    }
    return scheduled;
  }
}
