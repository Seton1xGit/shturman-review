import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { CampaignControlOperations } from "../campaigns/control-operations";
import { todayInTimeZone } from "../campaigns/budget-plan";
import { verifiedDirectClient } from "../connections/direct-client";
import type { DirectConfiguration } from "../connections/direct";
import { DirectStatisticsScope } from "../statistics/direct-scope";
import { DirectCostReport, prepareDirectCostReportRequest, type SavedDirectCostReportRequest } from "../integrations/direct-cost-report";
import { DIRECT_REPORT_TRANSPORT } from "../integrations/yandex-direct";
import { economicCohortWindow } from "./cohort-policy";

const target = z.object({ executionId: z.uuid(), campaignId: z.number().int().positive().safe(), purpose: z.enum(["cohort", "total"]) }).strict();
type Target = z.infer<typeof target>;
type ReportSnapshot = Extract<Awaited<ReturnType<DirectCostReport["readSaved"]>>, { status: "ready" }>;
type Row = { id: string; owner_id: string; business_id: string; plan_id: string; execution_id: string; campaign_id: string;
  purpose: "cohort" | "total"; source_hash: string; request: SavedDirectCostReportRequest; created_at: Date; deadline_at: Date;
  state: "pending" | "ready" | "failed" | "stale"; next_check_at: Date | null; lease_id: string | null; lease_until: Date | null;
  snapshot: ReportSnapshot | null; reason: "provider_error" | "expired" | "source_changed" | null };
const view = (row: Row) => ({ id: row.id, businessId: row.business_id, planId: row.plan_id, campaignId: row.campaign_id,
  purpose: row.purpose, sourceHash: row.source_hash, state: row.state, snapshot: row.snapshot, reason: row.reason,
  createdAt: row.created_at.toISOString(), nextCheckAt: row.next_check_at?.toISOString() ?? null });
const changed = () => new DomainError("Источники отчёта изменились. Старый результат не применяется.", 409);

/** Durable, read-only reports for exact campaign costs and the entire reserved budget. */
async function lockOwner(db: PoolClient, owner: string) {
  if (!(await db.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [owner])).rowCount) throw new DomainError("Владелец не найден.", 404);
}

export class OptimizationReports {
  private readonly controls: CampaignControlOperations;
  private readonly scope: DirectStatisticsScope;
  constructor(private readonly pool: Pool, private readonly config: DirectConfiguration | null, private readonly fetcher: typeof fetch = fetch,
    private readonly options: { signal?: AbortSignal } = {}) { this.controls = new CampaignControlOperations(pool); this.scope = new DirectStatisticsScope(pool); }
  private async context(db: PoolClient, owner: string, value: Target) {
    const current = await this.controls.inspectWithin(db, owner, { executionId: value.executionId, campaignId: value.campaignId });
    const source = current.source.current, scope = await this.scope.readInTransaction(db, owner, source.businessId);
    if (scope.state !== "ready" || !scope.campaignIds.includes(value.campaignId) || source.timeZone !== "Europe/Moscow") throw changed();
    const now = (await db.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
    const today = todayInTimeZone(source.timeZone, now), cohort = economicCohortWindow({ startsOn: source.startsOn, endsOn: source.endsOn, timeZone: source.timeZone }, now);
    if (today < source.startsOn || today > source.endsOn || (value.purpose === "cohort" && !cohort)) return null;
    const steps = (await db.query<{ id: string; campaign_id: string; verification: unknown }>(`SELECT s.id,s.provider_id::text campaign_id,s.verification
      FROM campaign_executions e JOIN campaign_financial_plans f ON f.id=e.financial_plan_id
      JOIN campaign_execution_steps s ON s.execution_id=e.id AND s.kind='create_campaign'
      WHERE e.owner_id=$1 AND f.plan_id=$2 AND s.state='verified' AND NOT s.observations_pending ORDER BY s.id LIMIT 21`, [owner, source.planId])).rows;
    if (!steps.length || steps.length > 20 || steps.some(s => !scope.campaignIds.some(id => String(id) === s.campaign_id))) throw changed();
    const ids = [...new Set(steps.map(s => Number(s.campaign_id)))].sort((a, b) => a - b);
    if (!ids.includes(value.campaignId)) throw changed();
    const period = value.purpose === "cohort" ? { startsOn: cohort!.startsOn, endsOn: cohort!.endsOn } : { startsOn: source.startsOn, endsOn: today };
    const request = { ...period, currency: "RUB" as const, campaignIds: value.purpose === "cohort" ? [value.campaignId] : ids };
    return { current, now, request, businessId: source.businessId, planId: source.planId,
      hash: createHash("sha256").update(JSON.stringify([current.hash, scope.sourceHash, steps, request])).digest("hex") };
  }
  private async currentContext(db: PoolClient, owner: string, row: Row) {
    try {
      const current = await this.context(db, owner, { executionId: row.execution_id, campaignId: Number(row.campaign_id), purpose: row.purpose });
      return current && row.request.cycleId === row.id && isDeepStrictEqual(row.request.request, current.request) ? current : null;
    }
    catch (error) { if (error instanceof DomainError) return null; throw error; }
  }

  async prepare(owner: string, input: unknown) {
    const value = target.parse(input);
    return transaction(this.pool, async db => {
      const current = await this.context(db, owner, value);
      if (!current) return { state: "waiting" as const, reason: "cohort_window_not_ready" as const };
      const previous = (await db.query<Row>(`SELECT * FROM optimization_reports WHERE owner_id=$1 AND execution_id=$2 AND campaign_id=$3 AND purpose=$4 AND source_hash=$5
        AND state IN ('pending','ready') AND created_at>clock_timestamp()-interval '15 minutes' ORDER BY created_at DESC,id DESC LIMIT 1 FOR UPDATE`,
        [owner, value.executionId, value.campaignId, value.purpose, current.hash])).rows[0];
      if (previous?.state === "ready" || (previous?.state === "pending" && previous.deadline_at > current.now)) return view(previous);
      if (previous) await db.query("UPDATE optimization_reports SET state='failed',reason='expired',next_check_at=NULL,lease_id=NULL,lease_until=NULL WHERE id=$1", [previous.id]);
      const id = randomUUID(), saved = prepareDirectCostReportRequest(current.request, id, current.now);
      const row = (await db.query<Row>(`INSERT INTO optimization_reports(id,owner_id,business_id,plan_id,execution_id,campaign_id,purpose,source_hash,request,created_at,deadline_at,next_check_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10::timestamptz+interval '5 minutes',$10) RETURNING *`,
        [id, owner, current.businessId, current.planId, value.executionId, value.campaignId, value.purpose, current.hash, JSON.stringify(saved), current.now])).rows[0]!;
      return view(row);
    });
  }
  async readWithin(db: PoolClient, owner: string, id: string) {
    z.uuid().parse(id); await lockOwner(db, owner);
    const row = (await db.query<Row>("SELECT * FROM optimization_reports WHERE id=$1 AND owner_id=$2", [id, owner])).rows[0];
    if (!row) throw new DomainError("Собственный отчёт не найден.", 404);
    const current = await this.currentContext(db, owner, row);
    if (!current || current.hash !== row.source_hash || row.created_at.getTime() <= current.now.getTime() - 15 * 60000) return { ...view(row), state: "stale" as const, snapshot: null };
    return view(row);
  }
  async read(owner: string, id: string) { return transaction(this.pool, db => this.readWithin(db, owner, id)); }
  async poll(owner: string, id: string) {
    this.options.signal?.throwIfAborted(); z.uuid().parse(id);
    const claim = await transaction(this.pool, async db => {
      await lockOwner(db, owner);
      const selected = (await db.query<Row>("SELECT * FROM optimization_reports WHERE id=$1 AND owner_id=$2 FOR UPDATE", [id, owner])).rows[0];
      if (!selected) throw new DomainError("Собственный отчёт не найден.", 404);
      if (selected.state !== "pending") return null;
      const now = (await db.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
      if (selected.deadline_at <= now) { await db.query("UPDATE optimization_reports SET state='failed',reason='expired',next_check_at=NULL,lease_id=NULL,lease_until=NULL WHERE id=$1", [id]); return null; }
      if (selected.lease_until && selected.lease_until > now) return null;
      const current = await this.currentContext(db, owner, selected);
      if (!current || current.hash !== selected.source_hash) { await db.query("UPDATE optimization_reports SET state='stale',reason='source_changed',next_check_at=NULL,lease_id=NULL,lease_until=NULL WHERE id=$1", [id]); return null; }
      const lease = randomUUID();
      await db.query("UPDATE optimization_reports SET lease_id=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1", [id, lease]);
      return { row: selected, lease, account: current.current.account };
    });
    if (!claim) return this.read(owner, id);
    let response: Awaited<ReturnType<DirectCostReport["readSaved"]>> | null = null;
    try {
      const guarded: typeof fetch = async (target, init) => {
        this.options.signal?.throwIfAborted();
        const url = new URL(String(target)), body = JSON.parse(String(init?.body));
        if (url.origin !== "https://api.direct.yandex.com" || url.search || url.hash || init?.method !== "POST"
          || !(url.pathname === "/json/v501/clients" && body.method === "get"
            || url.href === DIRECT_REPORT_TRANSPORT.endpoint && isDeepStrictEqual(body, { params: claim.row.request.params }))) throw changed();
        if (url.pathname.endsWith("/reports")) {
          await transaction(this.pool, async db => {
            await lockOwner(db, owner);
            const row = (await db.query<Row>("SELECT * FROM optimization_reports WHERE id=$1 AND owner_id=$2 FOR UPDATE", [id, owner])).rows[0];
            const now = (await db.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
            if (!row || row.state !== "pending" || row.lease_id !== claim.lease || !row.lease_until || row.lease_until <= now || row.deadline_at <= now) throw changed();
            const current = await this.currentContext(db, owner, row);
            if (!current || current.hash !== row.source_hash) throw changed();
          });
        }
        return this.fetcher(target, init);
      };
      const client = await verifiedDirectClient(this.pool, owner, claim.account, this.config, guarded);
      response = await new DirectCostReport(client).readSaved(claim.row.request);
    } catch { /* Read failures never become zero spend. The same saved request may be retried until its deadline. */ }
    await transaction(this.pool, async db => {
      await lockOwner(db, owner);
      const row = (await db.query<Row>("SELECT * FROM optimization_reports WHERE id=$1 AND owner_id=$2 FOR UPDATE", [id, owner])).rows[0]!;
      const now = (await db.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
      if (row.state !== "pending" || row.lease_id !== claim.lease || !row.lease_until || row.lease_until <= now) return;
      const current = await this.currentContext(db, owner, row);
      if (!current || current.hash !== row.source_hash) { await db.query("UPDATE optimization_reports SET state='stale',reason='source_changed',next_check_at=NULL,lease_id=NULL,lease_until=NULL WHERE id=$1", [id]); return; }
      if (row.deadline_at <= now) { await db.query("UPDATE optimization_reports SET state='failed',reason='expired',next_check_at=NULL,lease_id=NULL,lease_until=NULL WHERE id=$1", [id]); return; }
      if (response?.status === "ready") await db.query("UPDATE optimization_reports SET state='ready',snapshot=$2,next_check_at=NULL,lease_id=NULL,lease_until=NULL,reason=NULL WHERE id=$1", [id, JSON.stringify(response)]);
      else {
        const delay = response?.status === "pending" ? Math.max(1, Math.min(60, response.retryAfterSeconds)) : 60;
        await db.query("UPDATE optimization_reports SET next_check_at=clock_timestamp()+$2::int*interval '1 second',lease_id=NULL,lease_until=NULL,reason=$3 WHERE id=$1", [id, delay, response ? null : "provider_error"]);
      }
    });
    return this.read(owner, id);
  }
  async pollNext() {
    const row = (await this.pool.query<{ id: string; owner_id: string }>("SELECT id,owner_id FROM optimization_reports WHERE state='pending' AND next_check_at<=clock_timestamp() AND (lease_until IS NULL OR lease_until<=clock_timestamp()) ORDER BY next_check_at,id LIMIT 1")).rows[0];
    if (!row) return false;
    await this.poll(row.owner_id, row.id); return true;
  }
}
