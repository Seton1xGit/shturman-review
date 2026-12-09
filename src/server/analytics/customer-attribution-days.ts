import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { CustomerAttribution } from "./customer-attribution";
import { MetrikaLogSnapshots } from "./metrika-log-snapshots";

type Plan = { id: string; check_id: string; receipt_id: string; owner_id: string; business_id: string; source_hash: string; counter_id: string; time_zone: string; fresh_after: Date;
  hits_from: string | null; hits_to: string | null; visits_from: string | null; visits_to: string | null; hits_next: string | null; visits_next: string | null };
type Export = { id: string; generation: number; source_hash: string; state: string; created_at: Date; job_state: string };
const columns = "p.*,p.hits_from::text,p.hits_to::text,p.visits_from::text,p.visits_to::text,p.hits_next::text,p.visits_next::text";
const days = (from: string | null, to: string | null) => from && to ? (Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000 + 1 : 0;

/** SQL-only planning. Existing leased snapshot jobs own all network operations. */
export class CustomerAttributionDays {
  private checks: CustomerAttribution;
  private logs: MetrikaLogSnapshots;
  constructor(private pool: Pool, key: string) { this.checks = new CustomerAttribution(pool, key); this.logs = new MetrikaLogSnapshots(pool, key); }

  private async owned(db: PoolClient, owner: string, business: string) {
    z.uuid().parse(business);
    if (!(await db.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE", [business, owner])).rowCount) throw new DomainError("Бизнес не найден.", 404);
  }
  private async row(db: PoolClient, owner: string, business: string, id: string) {
    const row = (await db.query<Plan>(`SELECT ${columns} FROM customer_attribution_day_plans p WHERE p.id=$1 AND p.owner_id=$2 AND p.business_id=$3 FOR UPDATE`, [z.uuid().parse(id), owner, business])).rows[0];
    if (!row) throw new DomainError("Очередь проверки оплаты не найдена.", 404);
    return row;
  }
  private async view(db: PoolClient, p: Plan) {
    const source = await this.checks.planningSourceWithin(db, p.owner_id, p.business_id, p.check_id), logs = await this.logs.sourceWithin(db, p.owner_id, p.business_id);
    const current = Boolean(source && source.receiptId === p.receipt_id && logs?.hash === p.source_hash);
    const counts = (await db.query<{ mapped: number; complete: number; invalid: number }>(`SELECT count(*)::int mapped,
      count(*) FILTER(WHERE e.state='complete' AND e.source_hash=$2 AND c.export_id=e.id)::int complete,
      count(*) FILTER(WHERE e.state IN ('rejected','stale','conflict') OR j.state='failed' OR (e.state='complete' AND c.export_id IS DISTINCT FROM e.id))::int invalid
      FROM customer_attribution_days d JOIN metrika_log_exports e ON e.id=d.export_id JOIN jobs j ON j.id=e.job_id
      LEFT JOIN metrika_log_current c ON c.owner_id=e.owner_id AND c.business_id=e.business_id AND c.slot_hash=e.slot_hash
      WHERE d.plan_id=$1`, [p.id, p.source_hash])).rows[0]!;
    const required = days(p.hits_from, p.hits_to) + days(p.visits_from, p.visits_to), enumerationDone = p.hits_next === null && p.visits_next === null;
    const state = !current ? "stale" : !p.hits_from ? "outside_window" : counts.invalid ? "attention" : enumerationDone && counts.complete === required ? "ready" : "collecting";
    return { id: p.id, checkId: p.check_id, state, current, required, mapped: counts.mapped, complete: current ? counts.complete : 0, enumerationDone,
      cursor: { hits: p.hits_next, visits: p.visits_next }, period: { hits: p.hits_from ? { from: p.hits_from, to: p.hits_to } : null, visits: p.visits_from ? { from: p.visits_from, to: p.visits_to } : null } };
  }

  async read(owner: string, business: string, id: string) {
    return transaction(this.pool, async db => { await this.owned(db, owner, business); return this.view(db, await this.row(db, owner, business, id)); });
  }

  async advance(owner: string, business: string, checkId: string) {
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business);
      const source = await this.checks.planningSourceWithin(db, owner, business, z.uuid().parse(checkId));
      if (!source) return null;
      const logSource = await this.logs.sourceWithin(db, owner, business);
      if (!logSource || String(source.counterId) !== logSource.context.counterId || source.period.timeZone !== logSource.context.timeZone) return null;
      // Shared across owners/businesses using the same counter; bigint-safe lock key.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`shturman:metrika-day-queue:${source.counterId}`]);
      let p = (await db.query<Plan>(`SELECT ${columns} FROM customer_attribution_day_plans p WHERE check_id=$1 FOR UPDATE`, [checkId])).rows[0];
      if (!p) {
        const id = randomUUID();
        await db.query("INSERT INTO customer_attribution_day_plans(id,check_id,owner_id,business_id,receipt_id,source_hash,counter_id,time_zone,fresh_after) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)", [id, checkId, owner, business, source.receiptId, logSource.hash, source.counterId, source.period.timeZone, source.period.processedObservedAt]);
        p = await this.row(db, owner, business, id);
      }
      if (p.source_hash !== logSource.hash || p.receipt_id !== source.receiptId) return this.view(db, p);
      const today = (await db.query<{ today: string }>("SELECT (clock_timestamp() AT TIME ZONE $1)::date::text AS today", [p.time_zone])).rows[0]!.today;
      for (let count = 0; count < 7; count++) {
        const candidates = (["hits", "visits"] as const).filter(s => p![`${s}_next`] !== null && p![`${s}_next`]! < today);
        candidates.sort((a, b) => p![`${a}_next`]!.localeCompare(p![`${b}_next`]!));
        const kind = candidates[0]; if (!kind) break;
        const day = p[`${kind}_next`]!;
        const existing = (await db.query<Export>(`SELECT e.*,j.state job_state FROM metrika_log_exports e JOIN jobs j ON j.id=e.job_id
          WHERE e.owner_id=$1 AND e.business_id=$2 AND e.counter_id=$3 AND e.day=$4 AND e.source=$5 ORDER BY e.generation DESC LIMIT 1`, [owner, business, p.counter_id, day, kind])).rows[0];
        let selected: { id: string; generation: number } | undefined;
        if (existing && existing.source_hash === p.source_hash && existing.created_at >= p.fresh_after) selected = existing;
        else {
          // Even an old unknown request must be resolved; never create a second POST to bypass it.
          if (existing && !["complete", "rejected", "stale", "conflict"].includes(existing.state)) break;
          const active = (await db.query<{ total: number }>("SELECT count(*)::int total FROM metrika_log_exports WHERE counter_id=$1 AND (state IN ('prepared','creating','unknown','processing','reading') OR (state='complete' AND cleanup_state<>'cleaned'))", [p.counter_id])).rows[0]!.total;
          if (active >= 2) break;
          selected = await this.logs.prepareWithin(db, owner, business, { id: randomUUID(), day, source: kind, refresh: true });
        }
        await db.query("INSERT INTO customer_attribution_days(plan_id,owner_id,business_id,source,day,export_id,generation) VALUES($1,$2,$3,$4,$5,$6,$7)", [p.id, owner, business, kind, day, selected.id, selected.generation]);
        // Column names are from the fixed two-value list, never user input.
        await db.query(`UPDATE customer_attribution_day_plans SET ${kind}_next=CASE WHEN ${kind}_next=${kind}_to THEN NULL ELSE ${kind}_next+1 END WHERE id=$1`, [p.id]);
        p = await this.row(db, owner, business, p.id);
      }
      const result = await this.view(db, p);
      await db.query("UPDATE customer_attribution_day_plans SET next_check_at=clock_timestamp()+$2::interval WHERE id=$1", [p.id, ["ready", "attention", "outside_window", "stale"].includes(result.state) ? "1 hour" : "30 seconds"]);
      return result;
    });
  }

  async schedule(limit = 4) {
    z.number().int().min(1).max(16).parse(limit);
    const candidates = (await this.pool.query<{ id: string; owner_id: string; business_id: string }>(`SELECT c.id,c.owner_id,c.business_id FROM customer_attribution_checks c
      LEFT JOIN customer_attribution_day_plans p ON p.check_id=c.id WHERE c.state='processed' AND customer_projection_input_is_current(c.input_id)
      AND (p.id IS NULL OR p.next_check_at<=clock_timestamp()) ORDER BY coalesce(p.next_check_at,c.created_at),c.id LIMIT $1`, [limit])).rows;
    let advanced = 0;
    for (const candidate of candidates) {
      try { if (await this.advance(candidate.owner_id, candidate.business_id, candidate.id)) advanced++; }
      catch {
        await this.pool.query("UPDATE customer_attribution_day_plans SET next_check_at=clock_timestamp()+interval '5 minutes' WHERE check_id=$1", [candidate.id]);
      }
    }
    return advanced;
  }
}
