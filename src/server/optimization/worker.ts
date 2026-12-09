import type { Pool } from "pg";
import { z } from "zod";
import { DomainError } from "../errors";
import type { DirectConfiguration } from "../connections/direct";
import { CampaignControlOperations } from "../campaigns/control-operations";
import { CampaignControlWorker } from "../campaigns/control-worker";
import { OptimizationDecisions } from "./store";
import { OptimizationReports } from "./reports";

/** Ordinary worker scheduling. Mutations use the same persistent one-use control path as manual actions. */
export class OptimizationWorker {
  private readonly decisions: OptimizationDecisions;
  private readonly reports: OptimizationReports;
  private readonly controls: CampaignControlWorker;
  private readonly operations: CampaignControlOperations;
  constructor(private readonly pool: Pool, config: DirectConfiguration | null, fetcher: typeof fetch = fetch,
    private readonly options: { signal?: AbortSignal } = {}) {
    const bounded: typeof fetch = (url, init) => {
      options.signal?.throwIfAborted();
      const signal = options.signal ? AbortSignal.any([options.signal, ...(init?.signal ? [init.signal] : [])]) : init?.signal;
      return fetcher(url, { ...init, signal });
    };
    this.decisions = new OptimizationDecisions(pool, config, bounded); this.reports = new OptimizationReports(pool, config, bounded, options);
    this.controls = new CampaignControlWorker(pool, config, undefined, bounded, options); this.operations = new CampaignControlOperations(pool);
  }
  async drive(owner: string, id: string) {
    this.options.signal?.throwIfAborted();
    const decision = await this.decisions.work(owner, id);
    if (decision.state !== "pending" || !["increase", "pause_budget", "pause_trial", "pause_inefficient"].includes(decision.kind)) return this.decisions.synchronize(owner, id);
    if (decision.kind === "increase" && process.env.AD_SPENDING_ENABLED !== "true") return this.decisions.synchronize(owner, id);
    let prepared: Awaited<ReturnType<CampaignControlWorker["prepare"]>>;
    try { prepared = await this.controls.prepare(owner, { operationId: decision.command_operation_id, executionId: decision.execution_id,
      campaignId: Number(decision.campaign_id), kind: decision.kind === "increase" ? "increase" : "stop", optimizationDecisionId: id,
      ...(decision.proposed_net_limit_micros === null ? {} : { targetSpendLimitMicros: Number(decision.proposed_net_limit_micros) }), explanation: decision.explanation }); }
    catch { await this.decisions.failUnbound(owner, id); return this.decisions.synchronize(owner, id); }
    try { await this.controls.run(owner, prepared.id); }
    catch { /* No retry of a write here. The persistent controller owns expiry and reconciliation. */ }
    return this.decisions.synchronize(owner, id);
  }
  async review(owner: string, input: unknown) {
    this.options.signal?.throwIfAborted();
    const value = z.object({ executionId: z.uuid(), campaignId: z.number().int().positive().safe() }).strict().parse(input);
    const decision = await this.decisions.review(owner, value);
    return decision.state === "pending" ? this.drive(owner, decision.id) : this.decisions.latest(owner, decision.business_id);
  }
  async tick() {
    this.options.signal?.throwIfAborted();
    const result = (await this.pool.query<{ id: string; owner_id: string }>(`SELECT d.id,d.owner_id FROM optimization_decisions d
      JOIN campaign_control_operations c ON c.optimization_decision_id=d.id
      WHERE (d.state='pending' AND c.state IN ('verified','rejected','cancelled','stale','unknown'))
        OR (d.state='attention' AND c.state='verified')
        OR (d.state='attention' AND c.transmitted_at IS NULL AND c.state IN ('rejected','cancelled','stale'))
      ORDER BY d.checked_at,d.id LIMIT 1`)).rows[0];
    if (result) { await this.decisions.synchronize(result.owner_id, result.id); return true; }
    const expired = (await this.pool.query<{ id: string; owner_id: string; decision_id: string }>(`SELECT c.id,c.owner_id,c.optimization_decision_id decision_id
      FROM campaign_control_operations c WHERE c.optimization_decision_id IS NOT NULL AND c.transmitted_at IS NULL
      AND (c.state='prepared' AND (c.specification->>'expiresAt')::timestamptz<=clock_timestamp()
        OR c.state IN ('dispatch_possible','unknown','pending') AND c.dispatch_until<=clock_timestamp()) ORDER BY c.created_at,c.id LIMIT 1`)).rows[0];
    if (expired) { await this.operations.expireUnsent(expired.owner_id, expired.id); await this.decisions.synchronize(expired.owner_id, expired.decision_id); return true; }
    const orphan = (await this.pool.query<{ id: string; owner_id: string }>(`SELECT d.id,d.owner_id FROM optimization_decisions d
      WHERE d.state='pending' AND (d.kind<>'increase' OR $1) AND NOT EXISTS(SELECT 1 FROM campaign_control_operations c WHERE c.optimization_decision_id=d.id)
      ORDER BY d.created_at,d.id LIMIT 1`, [process.env.AD_SPENDING_ENABLED === "true"])).rows[0];
    if (orphan) { await this.drive(orphan.owner_id, orphan.id); return true; }
    // Pausing new spending does not disable the separate protective budget-stop worker or reconciliation above.
    if (process.env.AD_SPENDING_ENABLED !== "true") return false;
    if (await this.reports.pollNext()) return true;
    const candidate = (await this.pool.query<{ owner_id: string; execution_id: string; campaign_id: string }>(`SELECT e.owner_id,e.id execution_id,s.provider_id::text campaign_id
      FROM campaign_executions e JOIN campaign_financial_plans f ON f.id=e.financial_plan_id JOIN budget_plans p ON p.id=f.plan_id
      JOIN campaign_execution_steps s ON s.execution_id=e.id AND s.kind='create_campaign' AND s.state='verified' AND NOT s.observations_pending
      LEFT JOIN LATERAL(SELECT d.checked_at FROM optimization_decisions d WHERE d.execution_id=e.id AND d.campaign_id=s.provider_id ORDER BY checked_at DESC,id DESC LIMIT 1) last ON true
      WHERE e.mode='financial_drafts' AND e.active AND NOT e.cancel_requested AND f.cancelled_at IS NULL AND p.status='active'
        AND (clock_timestamp() AT TIME ZONE 'Europe/Moscow')::date BETWEEN p.starts_on AND p.ends_on
        AND (last.checked_at IS NULL OR last.checked_at<=clock_timestamp()-interval '5 minutes')
      ORDER BY last.checked_at NULLS FIRST,e.id,s.ordinal LIMIT 1`)).rows[0];
    if (!candidate) return false;
    const selection = { executionId: candidate.execution_id, campaignId: Number(candidate.campaign_id) };
    try { await this.review(candidate.owner_id, selection); }
    catch (error) {
      if (this.options.signal?.aborted) return false;
      await this.decisions.recordBlocked(candidate.owner_id, selection, error instanceof DomainError ? "source_changed" : "provider_unavailable");
    }
    return true;
  }
}
