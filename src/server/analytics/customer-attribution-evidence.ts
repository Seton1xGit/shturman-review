import { randomUUID } from "node:crypto";
import { customerAttributionStatus, type CustomerAttributionStatus } from "../../lib/customer-attribution-status";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import { requireJobLease, finishJob, type Job } from "../jobs/store";
import { DirectStatisticsScope } from "../statistics/direct-scope";
import type { MetrikaLogHit, MetrikaLogVisit } from "../integrations/metrika-log-data";
import { CustomerAttribution } from "./customer-attribution";
import { MetrikaLogSnapshots } from "./metrika-log-snapshots";
import { matchAttributionSelection, type AttributionLocated, type AttributionMatchInput } from "./customer-attribution-match";

type Result = ReturnType<typeof matchAttributionSelection>;
type Scan = { id: string; owner_id: string; business_id: string; day_plan_id: string; input_id: string; job_id: string; source_hash: string; phase: "hits" | "visits" | "complete" | "stale"; job_state: string; result: Result | null; check_id: string; updated_at: Date };
type Part = { export_id: string; generation: number; source: "hits" | "visits"; part_number: number; sha256: string; row_count: number };
type Match = Part & { row_index: number };

/** Durable two-pass reader; no network and no unbounded materialization of log days. */
export class CustomerAttributionEvidence {
  private checks: CustomerAttribution; private logs: MetrikaLogSnapshots; private scope: DirectStatisticsScope;
  constructor(private pool: Pool, key: string) { this.checks = new CustomerAttribution(pool, key); this.logs = new MetrikaLogSnapshots(pool, key); this.scope = new DirectStatisticsScope(pool); }
  private async owned(db: PoolClient, owner: string, business: string) {
    z.uuid().parse(business);
    if (!(await db.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE", [business, owner])).rowCount) throw new DomainError("Бизнес не найден.", 404);
  }
  private async row(db: PoolClient, owner: string, business: string, id: string) {
    const row = (await db.query<Scan>("SELECT s.*,p.check_id,j.state job_state FROM customer_attribution_scans s JOIN customer_attribution_day_plans p ON p.id=s.day_plan_id JOIN jobs j ON j.id=s.job_id WHERE s.id=$1 AND s.owner_id=$2 AND s.business_id=$3 FOR UPDATE OF s", [z.uuid().parse(id), owner, business])).rows[0];
    if (!row) throw new DomainError("Проверка рекламной связи не найдена.", 404); return row;
  }

  private async sizeAllowed(db: PoolClient, plan: string) {
    return (await db.query<{ allowed: boolean }>("SELECT customer_attribution_scan_size_allowed(count(*),coalesce(sum(e.row_count),0)::bigint) allowed FROM customer_attribution_days d JOIN metrika_log_exports e ON e.id=d.export_id WHERE d.plan_id=$1", [plan])).rows[0]!.allowed;
  }
  private async context(db: PoolClient, row: Scan): Promise<AttributionMatchInput | null> {
    const source = await this.checks.evidenceSourceWithin(db, row.owner_id, row.business_id, row.check_id);
    const logs = await this.logs.sourceWithin(db, row.owner_id, row.business_id);
    if (!await this.sizeAllowed(db, row.day_plan_id)) return null;
    if (!source || !logs || source.inputId !== row.input_id || logs.hash !== row.source_hash || !(await db.query<{ ready: boolean }>("SELECT customer_attribution_days_are_ready($1) ready", [row.day_plan_id])).rows[0]!.ready) return null;
    const p = source.period;
    return { counterId: source.counterId, goalId: source.goalId, uploadId: source.uploadId, identifier: source.identifier, sourceHash: logs.hash,
      paidAt: p.paidAt, permittedAt: p.permittedAt, providerCreatedAt: p.providerCreatedAt, processedObservedAt: p.processedObservedAt, timeZone: p.timeZone,
      scope: { state: "blocked", sourceHash: "0".repeat(64), campaignIds: [] } };
  }
  async prepare(owner: string, business: string, planId: string) {
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business);
      const plan = (await db.query<{ id: string; check_id: string; source_hash: string }>("SELECT id,check_id,source_hash FROM customer_attribution_day_plans WHERE id=$1 AND owner_id=$2 AND business_id=$3 FOR UPDATE", [z.uuid().parse(planId), owner, business])).rows[0];
      if (!plan) throw new DomainError("Период проверки не найден.", 404);
      const previous = (await db.query<{ id: string; job_id: string }>("SELECT id,job_id FROM customer_attribution_scans WHERE day_plan_id=$1", [planId])).rows[0];
      if (previous) return { id: previous.id, jobId: previous.job_id };
      const source = await this.checks.evidenceSourceWithin(db, owner, business, plan.check_id), logs = await this.logs.sourceWithin(db, owner, business);
      if (!source || !logs || logs.hash !== plan.source_hash || !(await db.query<{ ready: boolean }>("SELECT customer_attribution_days_are_ready($1) ready", [planId])).rows[0]!.ready) throw new DomainError("Дождитесь полного актуального набора дней.", 409);
      if (!await this.sizeAllowed(db, planId)) throw new DomainError("Объём данных превышает предел одной проверки. Нужен отдельный разбор.", 409);
      const id = randomUUID(), job = randomUUID();
      await db.query("INSERT INTO customer_attribution_scans(id,owner_id,business_id,day_plan_id,input_id,job_id,source_hash) VALUES($1,$2,$3,$4,$5,$6,$7)", [id, owner, business, planId, source.inputId, job, logs.hash]);
      await db.query("INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload) VALUES($1,$2,'customer_attribution_evidence',$3,$4)", [job, owner, `customer-attribution-evidence:${planId}`, JSON.stringify({ businessId: business, scanId: id })]);
      await recordEvent(db, owner, business, `customer-attribution-scan:${id}:prepared`, "customer_attribution_scan_prepared", "Данные собраны. Проверяем, относится ли первая оплата к нашей рекламе.", { scanId: id });
      return { id, jobId: job };
    });
  }
  private async matches(db: PoolClient, row: Scan, source: "hits" | "visits") {
    return (await db.query<Match>("SELECT r.export_id,r.generation,r.source,r.part_number,r.sha256,r.row_count,i.value::int row_index FROM customer_attribution_scan_parts r CROSS JOIN LATERAL jsonb_array_elements_text(r.matching_indices) i(value) WHERE r.scan_id=$1 AND r.source=$2 ORDER BY r.export_id,r.part_number,i.value::int LIMIT 2", [row.id, source])).rows;
  }
  private async located(db: PoolClient, row: Scan, match: Match) {
    const data = await this.logs.readPartWithin(db, row.owner_id, row.business_id, match.export_id, match.part_number);
    const item = data.rows[match.row_index];
    if (!item || data.rowCount !== match.row_count) throw new DomainError("Сохранённая строка проверки изменилась.", 409);
    return { row: item, reference: { exportId: match.export_id, generation: match.generation, partNumber: match.part_number, rowIndex: match.row_index, sha256: match.sha256 } };
  }
  private async reschedule(db: PoolClient, job: Job) {
    await requireJobLease(db, job);
    await db.query("UPDATE jobs SET state='pending',attempts=0,run_after=clock_timestamp()+interval '1 second',lease_token=NULL,lease_until=NULL,finished_at=NULL,last_error=NULL WHERE id=$1", [job.id]);
    return false;
  }
  private async result(db: PoolClient, row: Scan, job: Job, result: Result) {
    await requireJobLease(db, job);
    const current = await this.context(db, row);
    const scope = result.kind === "candidate" ? await this.scope.readInTransaction(db, row.owner_id, row.business_id) : null;
    if (!current || (result.kind === "candidate" && (scope?.state !== "ready" || scope.sourceHash !== result.scopeHash))) {
      await db.query("UPDATE customer_attribution_scans SET phase='stale' WHERE id=$1", [row.id]);
    } else {
      await db.query("UPDATE customer_attribution_scans SET phase='complete',result=$2 WHERE id=$1", [row.id, JSON.stringify(result)]);
      await recordEvent(db, row.owner_id, row.business_id, `customer-attribution-scan:${row.id}:result`, "customer_attribution_scan_result",
        result.kind === "candidate" ? "Найдена связь первой оплаты с нашей рекламной кампанией." : "Связь первой оплаты с рекламой пока не подтверждена. Сохранили результат проверки.", { scanId: row.id, kind: result.kind, ...(result.kind === "needs_data" ? { reason: result.reason } : {}) });
    }
    return finishJob(db, job);
  }
  async step(job: Job, signal?: AbortSignal) {
    if (job.kind !== "customer_attribution_evidence") throw new DomainError("Неверная задача проверки связи.");
    const payload = z.object({ businessId: z.uuid(), scanId: z.uuid() }).strict().parse(job.payload);
    return transaction(this.pool, async db => {
      signal?.throwIfAborted(); await this.owned(db, job.owner_id, payload.businessId);
      const row = await this.row(db, job.owner_id, payload.businessId, payload.scanId);
      if (row.job_id !== job.id) throw new DomainError("Задача относится к другой проверке.", 409);
      const input = await this.context(db, row); await requireJobLease(db, job);
      if (["complete", "stale"].includes(row.phase)) return finishJob(db, job);
      if (!input) { await db.query("UPDATE customer_attribution_scans SET phase='stale' WHERE id=$1", [row.id]); return finishJob(db, job); }
      const hits = await this.matches(db, row, "hits");
      const hit = row.phase === "visits" && hits.length === 1 ? await this.located(db, row, hits[0]!) : null;
      const pending = (await db.query<Part>(`SELECT d.export_id,d.generation,d.source,p.part_number,p.sha256,p.row_count FROM customer_attribution_days d JOIN metrika_log_parts p ON p.export_id=d.export_id
        LEFT JOIN customer_attribution_scan_parts r ON r.scan_id=$1 AND r.export_id=p.export_id AND r.part_number=p.part_number
        WHERE d.plan_id=$2 AND d.source=$3 AND r.scan_id IS NULL ORDER BY d.day,d.export_id,p.part_number LIMIT $4`, [row.id, row.day_plan_id, row.phase, row.phase === "hits" ? 2 : 1])).rows;
      if (pending.length) {
        for (const part of pending) {
          signal?.throwIfAborted(); await requireJobLease(db, job);
          const data = await this.logs.readPartWithin(db, row.owner_id, row.business_id, part.export_id, part.part_number), indices: number[] = [];
          for (let index = 0; index < data.rows.length; index++) {
            const item = data.rows[index]!;
            if ((item.kind === "hit" && item.offlineUploadId === input.uploadId) || (item.kind === "visit" && hit?.row.kind === "hit" && item.visitId === hit.row.visitId)) { if (indices.length < 2) indices.push(index); }
          }
          signal?.throwIfAborted(); await requireJobLease(db, job);
          await db.query("INSERT INTO customer_attribution_scan_parts(scan_id,owner_id,business_id,export_id,generation,source,part_number,sha256,row_count,matching_indices,lease_token) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", [row.id, row.owner_id, row.business_id, part.export_id, part.generation, part.source, part.part_number, part.sha256, data.rowCount, JSON.stringify(indices), job.lease_token]);
        }
        return this.reschedule(db, job);
      }
      if (row.phase === "hits") {
        if (hits.length !== 1) return this.result(db, row, job, { kind: "needs_data", reason: hits.length ? "ambiguous_hit" : "hit_missing" });
        await db.query("UPDATE customer_attribution_scans SET phase='visits' WHERE id=$1", [row.id]); return this.reschedule(db, job);
      }
      if (!hit || hit.row.kind !== "hit") throw new DomainError("Не найдено собственное событие проверки.", 409);
      const hitRows: AttributionLocated<MetrikaLogHit>[] = [{ row: hit.row, reference: hit.reference }];
      const visits = await this.matches(db, row, "visits");
      const scope = await this.scope.readInTransaction(db, row.owner_id, row.business_id);
      input.scope = { state: scope.state, sourceHash: scope.sourceHash, campaignIds: scope.campaignIds.map(String) };
      let result: Result;
      if (visits.length > 1) {
        const early = matchAttributionSelection(input, hitRows, [], new Date());
        result = early.kind === "needs_data" && early.reason !== "visit_missing" ? early : { kind: "needs_data", reason: "ambiguous_visit" };
      } else {
        const selected = visits[0] ? await this.located(db, row, visits[0]) : null;
        const visitRows: AttributionLocated<MetrikaLogVisit>[] = selected?.row.kind === "visit" ? [{ row: selected.row, reference: selected.reference }] : [];
        result = matchAttributionSelection(input, hitRows, visitRows, new Date());
      }
      signal?.throwIfAborted(); return this.result(db, row, job, result);
    });
  }
  async schedule(limit = 4) {
    z.number().int().min(1).max(16).parse(limit);
    const plans = (await this.pool.query<{ id: string; owner_id: string; business_id: string }>("SELECT p.id,p.owner_id,p.business_id FROM customer_attribution_day_plans p WHERE customer_attribution_days_are_ready(p.id) AND NOT EXISTS(SELECT 1 FROM customer_attribution_scans s WHERE s.day_plan_id=p.id) ORDER BY p.created_at,p.id LIMIT $1", [limit])).rows;
    let prepared = 0;
    for (const p of plans) { try { await this.prepare(p.owner_id, p.business_id, p.id); prepared++; } catch { /* Rechecked on the next bounded schedule. */ } }
    return prepared;
  }
  async read(owner: string, business: string, id: string) {
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business);
      return this.readWithin(db, owner, business, id);
    });
  }

  private async readWithin(db: PoolClient, owner: string, business: string, id: string) {
    const row = await this.row(db, owner, business, id), current = await this.context(db, row);
    const candidate = row.result?.kind === "candidate" ? row.result : null;
    const scope = candidate ? await this.scope.readInTransaction(db, owner, business) : null;
    // Extending the owned inventory does not revoke a still-owned campaign. Current account/source checks remain mandatory.
    const valid = Boolean(row.phase !== "stale" && current && (!candidate || (scope?.state === "ready" && scope.campaignIds.some(id => String(id) === candidate.campaignId))));
    return { id: row.id, jobId: row.job_id, phase: row.phase, current: valid, state: !valid || row.phase === "stale" ? "stale" : row.phase !== "complete" ? row.job_state === "failed" ? "attention" : "checking" : row.result?.kind === "candidate" ? "confirmed" : "needs_data", historicalResult: row.result };
  }

  /** Server-side cohort reading under the caller's existing transaction; never trusts historical JSON alone. */
  async readForAnalysisWithin(db: PoolClient, owner: string, business: string, person: string) {
    await this.owned(db, owner, business);
    if (!(await db.query("SELECT id FROM customer_ledger_people WHERE id=$1 AND owner_id=$2 AND business_id=$3 AND NOT test_mode", [person, owner, business])).rowCount) {
      throw new DomainError("Клиент этого бизнеса не найден.", 404);
    }
    const rows = (await db.query<{ id: string }>(`SELECT s.id FROM customer_attribution_scans s
      JOIN customer_projections p ON p.current_input_id=s.input_id AND p.owner_id=s.owner_id AND p.business_id=s.business_id
      JOIN metrika_connections m ON m.business_id=p.business_id AND m.owner_id=p.owner_id AND m.counter_id=p.counter_id AND m.status='connected'
      WHERE s.owner_id=$1 AND s.business_id=$2 AND p.person_id=$3
      ORDER BY s.created_at DESC,s.id LIMIT 2`, [owner, business, person])).rows;
    if (rows.length !== 1) return { state: rows.length ? "attention" as const : "waiting" as const, current: false, id: null, historicalResult: null };
    return this.readWithin(db, owner, business, rows[0]!.id);
  }

  async readPersonStatus(owner: string, business: string, input: unknown): Promise<CustomerAttributionStatus> {
    const value=z.object({personId:z.uuid(),testMode:z.boolean()}).strict().parse(input);
    return transaction(this.pool,async db=>{
      await this.owned(db,owner,business);
      if(!(await db.query("SELECT id FROM customer_ledger_people WHERE id=$1 AND owner_id=$2 AND business_id=$3 AND test_mode=$4",[value.personId,owner,business,value.testMode])).rowCount)throw new DomainError("Клиент этого бизнеса и режима не найден.",404);
      const base={businessId:business,personId:value.personId,testMode:value.testMode,confirmed:false,verifiedAt:null};
      if(value.testMode)return customerAttributionStatus.parse({...base,state:"inactive"});
      const candidates=(await db.query<{id:string;updated_at:Date}>(`SELECT s.id,s.updated_at FROM customer_attribution_scans s JOIN customer_projections p ON p.current_input_id=s.input_id AND p.owner_id=s.owner_id AND p.business_id=s.business_id
        WHERE s.owner_id=$1 AND s.business_id=$2 AND p.person_id=$3 ORDER BY s.created_at DESC,s.id LIMIT 2`,[owner,business,value.personId])).rows;
      const candidate=candidates[0];
      if(!candidate||candidates.length!==1)return customerAttributionStatus.parse({...base,state:candidates.length?"attention":"waiting"});
      const result=await this.readWithin(db,owner,business,candidate.id);
      const confirmed=result.current&&result.state==="confirmed";
      return customerAttributionStatus.parse({...base,state:result.state,confirmed,verifiedAt:confirmed?candidate.updated_at.toISOString():null});
    });
  }
}
