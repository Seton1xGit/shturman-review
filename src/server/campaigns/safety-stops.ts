import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import { financialControlSource } from "./financial-plans";
import { DirectStatisticsCycles } from "../statistics/direct-cycles";
import { MetrikaConnections, metrikaConfiguration, type MetrikaConfiguration } from "../connections/metrika";
import { todayInTimeZone } from "./budget-plan";

export type SafetyReason = "spending_disabled" | "period_ended" | "source_changed" | "analytics_unavailable" | "report_stale" | "partial_preparation";
export const safetyExplanation: Record<SafetyReason, string> = {
  spending_disabled: "Разрешение рекламных расходов выключено.", period_ended: "Рекламный период закончился.",
  source_changed: "Условия подготовки или подключение изменились.", analytics_unavailable: "Не удалось подтвердить доступ к аналитике сайта.",
  report_stale: "Свежие полные сведения о расходах не подтверждены.", partial_preparation: "Подготовка рекламы не завершена и требует проверки.",
};
export type SafetyRecord = { id: string; owner_id: string; business_id: string; plan_id: string; execution_id: string; step_id: string; campaign_id: string; client_id: string; reason: SafetyReason; created_at: Date };
export type SafetyStatus = { id: string; campaign_id: string; reason: SafetyReason; channel: "search" | "network"; created_at: Date; state: "SUSPENDED" | "ENDED" | "ARCHIVED" | null; confirmed_at: Date | null; access_available: boolean; job_state: string | null; resumed_at: Date | null };
type Candidate = { step_id: string; owner_id: string; business_id: string; plan_id: string; execution_id: string; campaign_id: string; client_id: string;
  financial_plan_id: string | null; cancel_requested: boolean; created_at: Date; lease_until: Date | null; complete: boolean;
  starts_on: string; ends_on: string; time_zone: string; last_launch: string | null; launch_at: Date | null;
  proof: { dispatchId: string; paramsHash: string; verification: unknown } };

const candidates = `SELECT s.id step_id,e.owner_id,p.business_id,p.plan_id,e.id execution_id,s.provider_id::text campaign_id,p.client_id,
 e.financial_plan_id,e.cancel_requested,e.created_at,e.lease_until,
 NOT EXISTS(SELECT 1 FROM campaign_execution_steps other WHERE other.execution_id=e.id AND (other.state<>'verified' OR other.observations_pending)) complete,
 to_char(b.starts_on,'YYYY-MM-DD') starts_on,to_char(b.ends_on,'YYYY-MM-DD') ends_on,s.params#>>'{Campaigns,0,TimeZone}' time_zone,
 launch.id::text last_launch,launch.transmitted_at launch_at,
 jsonb_build_object('dispatchId',s.dispatch_id::text,'paramsHash',s.params_hash,'verification',s.verification) proof
 FROM campaign_execution_steps s JOIN campaign_executions e ON e.id=s.execution_id
 JOIN campaign_publications p ON p.id=e.publication_id AND p.owner_id=e.owner_id
 JOIN budget_plans b ON b.id=p.plan_id AND b.owner_id=e.owner_id
 LEFT JOIN LATERAL(SELECT id,transmitted_at FROM campaign_control_operations c WHERE c.execution_id=e.id AND c.campaign_id=s.provider_id
   AND c.kind='launch' AND c.transmitted_at IS NOT NULL ORDER BY c.transmitted_at DESC,c.id DESC LIMIT 1) launch ON true
 WHERE s.kind='create_campaign' AND s.state='verified' AND NOT s.observations_pending AND s.provider_id IS NOT NULL
 AND s.dispatch_id IS NOT NULL AND jsonb_typeof(s.verification->'id')='number' AND s.verification->>'state' IN ('OFF','ON','SUSPENDED','ENDED','ARCHIVED') AND s.verification->>'id'=s.provider_id::text AND s.verification->'matchesRequest'='true'::jsonb`;

export class CampaignSafetyStops {
  private cursor: string | null = null;
  private readonly health = new Map<string, { until: number; verified: boolean }>();
  constructor(private readonly pool: Pool, private readonly now: () => Date = () => new Date(),
    private readonly options: { metrika?: MetrikaConfiguration | null; fetcher?: typeof fetch; signal?: AbortSignal } = {}) {}

  private async probe(c: Candidate): Promise<boolean> {
    this.options.signal?.throwIfAborted();
    if (!c.launch_at || !c.complete || c.cancel_requested || process.env.AD_SPENDING_ENABLED !== "true" || c.ends_on < todayInTimeZone(c.time_zone, this.now())) return true;
    const row = (await this.pool.query(`SELECT m.id,m.counter_id::text,m.updated_at,m.tokens_envelope,b.website,jsonb_set(f.snapshot->'analytics','{goals}',COALESCE(
      (SELECT jsonb_agg(jsonb_build_object('provider_id',a.provider_id::text,'event_name',a.request_input->>'eventName') ORDER BY a.kind,a.id)
       FROM analytics_operations a WHERE a.owner_id=m.owner_id AND a.business_id=m.business_id AND a.source_id=m.id AND a.target_counter_id=m.counter_id
         AND a.website=b.website AND a.kind IN ('check_goal','lead_goal','paid_goal') AND a.state='verified'),'[]'::jsonb)) expected
      FROM metrika_connections m JOIN businesses b ON b.id=m.business_id AND b.owner_id=m.owner_id
      JOIN campaign_financial_plans f ON f.id=$3 AND f.owner_id=m.owner_id
      WHERE m.owner_id=$1 AND m.business_id=$2 AND m.status='connected' AND m.tokens_envelope IS NOT NULL AND (m.token_expires_at IS NULL OR m.token_expires_at>clock_timestamp())`,
      [c.owner_id, c.business_id, c.financial_plan_id])).rows[0];
    if (!row) return false;
    const key = createHash("sha256").update(JSON.stringify([c.owner_id, c.business_id, c.financial_plan_id, row])).digest("hex");
    const cached = this.health.get(key); if (cached && cached.until > Date.now()) return cached.verified;
    let verified = false;
    try {
      const configured = this.options.metrika === undefined ? metrikaConfiguration() : this.options.metrika;
      await new MetrikaConnections(this.pool, configured, this.options.fetcher ?? fetch).sourceHealth(c.owner_id, c.business_id, row.expected);
      verified = true;
    } catch { this.options.signal?.throwIfAborted(); }
    this.options.signal?.throwIfAborted();
    if (this.health.size >= 512) this.health.delete(this.health.keys().next().value!);
    this.health.set(key, { until: Date.now() + 60000, verified });
    return verified;
  }

  private async reason(db: PoolClient, c: Candidate, analyticsVerified: boolean): Promise<SafetyReason | null> {
    const now = this.now(), active = c.lease_until && c.lease_until.getTime() > now.getTime();
    const abandoned = !c.complete && !active && c.created_at.getTime() < now.getTime() - 300000;
    // Draft creation is intentionally allowed while spending is disabled. Never interrupt a normal fresh draft.
    if (!c.launch_at && !c.cancel_requested && !abandoned && c.ends_on >= todayInTimeZone(c.time_zone, now)) return null;
    if (c.cancel_requested || abandoned) return "partial_preparation";
    if (c.ends_on < todayInTimeZone(c.time_zone, now)) return "period_ended";
    if (process.env.AD_SPENDING_ENABLED !== "true") return "spending_disabled";
    if (!(await db.query("SELECT 1 FROM metrika_connections WHERE owner_id=$1 AND business_id=$2 AND status='connected' AND tokens_envelope IS NOT NULL AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp())", [c.owner_id, c.business_id])).rowCount) return "analytics_unavailable";
    if (!analyticsVerified) return "analytics_unavailable";
    if (!c.financial_plan_id) return "source_changed";
    try { await financialControlSource(db, c.owner_id, c.financial_plan_id, now); }
    catch (error) { if (error instanceof DomainError) return "source_changed"; throw error; }
    if (c.launch_at && now.getTime() - c.launch_at.getTime() > 300000) {
      const current = await new DirectStatisticsCycles(this.pool, this.now).readInTransaction(db, c.owner_id,
        { businessId: c.business_id, startsOn: c.starts_on, endsOn: todayInTimeZone(c.time_zone, now) });
      const fetched = current.latest?.state === "ready" ? Date.parse(current.latest.snapshot?.fetchedAt ?? "") : NaN;
      if (current.scope.state !== "ready" || !Number.isFinite(fetched) || now.getTime() - fetched > 300000 || fetched > now.getTime() + 5000) return "report_stale";
    }
    return null;
  }

  async scheduleOwner(owner: string): Promise<number> { return this.schedule(owner); }
  async schedule(owner?: string): Promise<number> {
    const rows = (await this.pool.query<Candidate>(candidates + " AND ($1::text IS NULL OR e.owner_id=$1) AND ($2::uuid IS NULL OR s.id>$2) ORDER BY s.id LIMIT 50", [owner ?? null, owner ? null : this.cursor])).rows;
    if (!owner) this.cursor = rows.length === 50 ? rows.at(-1)!.step_id : null;
    let count = 0, firstError: unknown;
    for (const candidate of rows) {
      try {
      const analyticsVerified = await this.probe(candidate);
      count += await transaction(this.pool, async db => {
      await db.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [candidate.owner_id]);
      const c = (await db.query<Candidate>(candidates + " AND s.id=$1 AND e.owner_id=$2", [candidate.step_id, candidate.owner_id])).rows[0];
      if (!c) return 0;
      const reason = await this.reason(db, c, analyticsVerified); if (!reason) return 0;
      const incident = createHash("sha256").update(JSON.stringify([c.step_id, c.proof, c.last_launch, reason, c.starts_on, c.ends_on])).digest("hex");
      const record = (await db.query<SafetyRecord>(`INSERT INTO campaign_safety_stops(id,owner_id,business_id,plan_id,execution_id,step_id,campaign_id,client_id,incident_hash,reason,proof)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(step_id,incident_hash) DO NOTHING RETURNING *`,
      [randomUUID(), c.owner_id, c.business_id, c.plan_id, c.execution_id, c.step_id, c.campaign_id, c.client_id, incident, reason, JSON.stringify(c.proof)])).rows[0];
      const stop = record ?? (await db.query<SafetyRecord>("SELECT * FROM campaign_safety_stops WHERE step_id=$1 AND incident_hash=$2", [c.step_id, incident])).rows[0]!;
      if (record) await recordEvent(db, c.owner_id, c.business_id, `safety-required:${stop.id}`, "campaign_safety_stop_required",
        `${safetyExplanation[reason]} Сохранено требование защитной остановки. Подтверждения Директа ещё нет; денежный резерв сохранён.`, { stopId: stop.id, campaignId: c.campaign_id, reason });
      const payload = JSON.stringify({ action: "safety_stop", stopId: stop.id }), key = `campaign-safety-stop:${stop.id}`;
      const inserted = await db.query("INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload) VALUES($1,$2,'budget_review',$3,$4) ON CONFLICT(owner_id,dedupe_key) DO NOTHING", [randomUUID(), c.owner_id, key, payload]);
      if (inserted.rowCount) return 1;
      return (await db.query(`UPDATE jobs SET state='pending',attempts=0,lease_token=NULL,lease_until=NULL,finished_at=NULL,last_error=NULL,run_after=clock_timestamp()
        WHERE owner_id=$1 AND dedupe_key=$2 AND payload=$3::jsonb AND state IN ('succeeded','failed') AND finished_at<=clock_timestamp()-interval '60 seconds'`, [c.owner_id, key, payload])).rowCount ?? 0;
    });
      } catch (error) { this.options.signal?.throwIfAborted(); firstError ??= error; }
    }
    if (firstError) throw firstError;
    return count;
  }

  async history(owner: string, businessId: string) {
    z.uuid().parse(businessId);
    return (await this.pool.query<SafetyStatus>(`SELECT h.id,h.campaign_id::text,h.reason,(SELECT s.channel FROM campaign_execution_steps s WHERE s.id=h.step_id) channel,h.created_at,c.state,c.created_at confirmed_at,j.state job_state,
      (SELECT max(ctrl.updated_at) FROM campaign_control_operations ctrl WHERE ctrl.execution_id=h.execution_id AND ctrl.campaign_id=h.campaign_id AND ctrl.state='verified' AND ctrl.kind='launch' AND ctrl.updated_at>COALESCE(c.created_at,h.created_at)) resumed_at,
      EXISTS(SELECT 1 FROM direct_connections d WHERE d.owner_id=h.owner_id AND d.client_id=h.client_id AND d.currency='RUB' AND d.status='connected'
        AND d.tokens_envelope IS NOT NULL AND (d.token_expires_at IS NULL OR d.token_expires_at>clock_timestamp())) access_available
      FROM (SELECT DISTINCT ON(execution_id,campaign_id) * FROM campaign_safety_stops WHERE owner_id=$1 AND business_id=$2 ORDER BY execution_id,campaign_id,created_at DESC,id DESC) h LEFT JOIN jobs j ON j.owner_id=h.owner_id AND j.dedupe_key='campaign-safety-stop:'||h.id::text LEFT JOIN LATERAL(SELECT state,created_at FROM campaign_safety_confirmations WHERE stop_id=h.id ORDER BY created_at DESC,permit_id DESC LIMIT 1) c ON true
      WHERE h.owner_id=$1 AND h.business_id=$2 ORDER BY h.created_at DESC,h.id DESC LIMIT 30`, [owner, businessId])).rows;
  }
}
