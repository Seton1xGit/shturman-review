import { createHmac, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import { eligibleCounters } from "../connections/metrika";
import type { MetrikaClient, MetrikaCounter } from "../integrations/metrika";
import { requireJobLease, type Job } from "../jobs/store";
import { CustomerProjections } from "./customer-projections";

type Goals = Awaited<ReturnType<MetrikaClient["goals"]>>;
type Observation = { kind: "response"; counter: MetrikaCounter; goals: Goals } | { kind: "denied" | "unknown" };
type Outcome = "verified" | "mismatch" | "denied" | "unknown";
type Row = { id: string; owner_id: string; business_id: string; projection_id: string; input_id: string; source_hash: string;
  job_id: string; job_state: string; generation: number; expired: boolean; fresh: boolean; created_at: Date;
  counter_id: string; source_context: { website: string; timeZone: string; leadGoalId: string; goalId: string }; event_name: string };
type Saved = { id: string; read_id: string; outcome: Outcome; accepted: boolean; response: unknown; observation_hash: string; observed_at: Date };
const payload = z.object({ businessId: z.uuid(), checkId: z.uuid() }).strict();

/** Certificates of access to an original input, never a new offline conversion. No HTTP here. */
export class CustomerAttributionSourceChecks {
  private readonly projections: CustomerProjections;
  private scheduleCursor: string | null = null;
  constructor(private readonly pool: Pool, private readonly key: string) { this.projections = new CustomerProjections(pool, key); }
  private hash(value: unknown) { return createHmac("sha256", Buffer.from(this.key, "base64")).update(JSON.stringify(["customer-attribution-source:v1", value])).digest("hex"); }
  private async owned(db: PoolClient, owner: string, business: string) {
    z.uuid().parse(business);
    if (!(await db.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE", [business, owner])).rowCount) throw new DomainError("Бизнес не найден.", 404);
  }
  private async row(db: PoolClient, owner: string, business: string, id: string) {
    const row = (await db.query<Row>(`SELECT s.*,j.state job_state,i.counter_id::text,i.source_context,i.event_name,
      clock_timestamp()>=s.created_at+interval '15 minutes' expired,clock_timestamp()<s.created_at+interval '1 hour' fresh
      FROM customer_attribution_source_checks s JOIN jobs j ON j.id=s.job_id AND j.owner_id=s.owner_id AND j.kind=s.job_kind
      JOIN customer_projection_inputs i ON i.id=s.input_id AND i.projection_id=s.projection_id AND i.owner_id=s.owner_id AND i.business_id=s.business_id
      WHERE s.id=$1 AND s.owner_id=$2 AND s.business_id=$3 FOR UPDATE OF s`, [z.uuid().parse(id), owner, business])).rows[0];
    if (!row) throw new DomainError("Проверка доступа не найдена.", 404); return row;
  }
  private async current(db: PoolClient, row: Row) {
    const candidate = await this.projections.historicalAttributionCandidate(db, row.owner_id, row.business_id, row.projection_id);
    return candidate?.inputId === row.input_id && candidate.sourceHash === row.source_hash &&
      (await db.query<{ current: boolean }>("SELECT customer_attribution_source_check_is_current($1) current", [row.id])).rows[0]!.current ? candidate : null;
  }
  async prepare(owner: string, business: string, projection: string) {
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business);
      const source = await this.projections.historicalAttributionCandidate(db, owner, business, projection);
      if (!source) throw new DomainError("Исходная оплата или источник изменились. Нужна проверка.", 409);
      const previous = (await db.query<{ id: string; generation: number; fresh: boolean }>("SELECT id,generation,clock_timestamp()<created_at+interval '1 hour' fresh FROM customer_attribution_source_checks WHERE input_id=$1 AND source_hash=$2 ORDER BY generation DESC LIMIT 1", [source.inputId, source.sourceHash])).rows[0];
      if (previous?.fresh) return { id: previous.id };
      const id = randomUUID(), job = randomUUID();
      await db.query(`INSERT INTO customer_attribution_source_checks(id,owner_id,business_id,projection_id,input_id,source_hash,generation,connection_id,token_hash,token_expires_at,job_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [id, owner, business, projection, source.inputId, source.sourceHash, (previous?.generation ?? 0) + 1,
        source.credential.connectionId, source.credential.tokenEnvelopeHash, source.credential.expiresAt, job]);
      await db.query("INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload) VALUES($1,$2,'customer_attribution_source',$3,$4)", [job, owner, `customer-attribution-source:${id}`, JSON.stringify({ businessId: business, checkId: id })]);
      await recordEvent(db, owner, business, `customer-attribution-source:${id}:prepared`, "customer_attribution_source_prepared", "Назначена проверка доступа к прежним данным аналитики. Оплата повторно не отправляется.", { checkId: id });
      return { id };
    });
  }
  private async live(db: PoolClient, job: Job) {
    if (job.kind !== "customer_attribution_source") throw new DomainError("Неверная задача проверки доступа.", 400);
    const value = payload.parse(job.payload); await this.owned(db, job.owner_id, value.businessId);
    const row = await this.row(db, job.owner_id, value.businessId, value.checkId);
    if (row.job_id !== job.id) throw new DomainError("Задача относится к другой проверке доступа.", 409);
    await requireJobLease(db, job);
    const accepted = (await db.query("SELECT id FROM customer_attribution_source_observations WHERE check_id=$1 AND accepted", [row.id])).rowCount;
    return { row, source: !accepted && !row.expired ? await this.current(db, row) : null };
  }
  async preflight(job: Job) {
    return transaction(this.pool, async db => {
      const { source } = await this.live(db, job);
      return source ? { kind: "ready" as const, ...source } : { kind: "done" as const };
    });
  }
  async allowRead(job: Job) {
    return transaction(this.pool, async db => {
      const { row, source } = await this.live(db, job);
      if (!source) throw new DomainError("Чтение прежнего источника больше не разрешено.", 409);
      const previous = (await db.query<{ id: string }>("SELECT id FROM customer_attribution_source_reads WHERE check_id=$1 AND lease_token=$2", [row.id, job.lease_token])).rows[0];
      if (previous) return previous;
      const id = randomUUID();
      await db.query("INSERT INTO customer_attribution_source_reads(id,check_id,owner_id,business_id,lease_token) VALUES($1,$2,$3,$4,$5)", [id, row.id, row.owner_id, row.business_id, job.lease_token]);
      await requireJobLease(db, job); return { id };
    });
  }
  private proof(row: Row, observation: Observation) {
    if (observation.kind !== "response") return { outcome: observation.kind as Outcome, response: null };
    const { counter } = observation, source = row.source_context;
    const goals = observation.goals.filter(g => [source.leadGoalId, source.goalId].includes(String(g.id))).map(goal => {
      const conditions = "conditions" in goal && Array.isArray(goal.conditions) ? goal.conditions : [];
      const condition = conditions.length === 1 ? z.object({ type: z.string().max(100), url: z.string().max(16384) }).parse(conditions[0]) : null;
      return { id: goal.id, type: goal.type, status: goal.status ?? null, conditionCount: conditions.length,
        conditionType: condition?.type ?? null, eventName: condition && condition.url.length <= 256 ? condition.url : null };
    }).sort((a, b) => a.id - b.id);
    const exact = (id: string, event: string) => goals.filter(g => String(g.id) === id && g.type === "action" && g.status === "Active" && g.conditionCount === 1 && g.conditionType === "exact" && g.eventName === event).length === 1;
    const matched = counter.id === Number(row.counter_id) && eligibleCounters([counter], source.website).length === 1 && counter.time_zone_name === source.timeZone &&
      goals.length === 2 && source.leadGoalId !== source.goalId && exact(source.leadGoalId, `shturman_lead_${row.business_id.replaceAll("-", "")}`) && exact(source.goalId, row.event_name);
    const response = { counter: { id: counter.id, status: counter.status, permission: counter.permission, site: counter.site2?.site ?? counter.site ?? null, time_zone_name: counter.time_zone_name ?? null }, goals };
    return { outcome: matched ? "verified" as const : "mismatch" as const, response };
  }
  async observe(job: Job, readId: string, observation: Observation, apply = true) {
    const value = payload.parse(job.payload); z.uuid().parse(readId);
    if (job.kind !== "customer_attribution_source") throw new DomainError("Неверная задача проверки доступа.", 400);
    return transaction(this.pool, async db => {
      await this.owned(db, job.owner_id, value.businessId);
      const row = await this.row(db, job.owner_id, value.businessId, value.checkId);
      const permit = (await db.query<{ lease_token: string }>("SELECT lease_token FROM customer_attribution_source_reads WHERE id=$1 AND check_id=$2 AND owner_id=$3 AND business_id=$4", [readId, row.id, job.owner_id, value.businessId])).rows[0];
      if (!permit || row.job_id !== job.id || permit.lease_token !== job.lease_token) throw new DomainError("Нет собственного разрешения чтения.", 409);
      const previous = (await db.query<Saved>("SELECT * FROM customer_attribution_source_observations WHERE read_id=$1", [readId])).rows[0];
      if (previous) return { accepted: previous.accepted, outcome: previous.outcome };
      const proof = this.proof(row, observation);
      const live = (await db.query<{ live: boolean }>("SELECT EXISTS(SELECT 1 FROM jobs WHERE id=$1 AND owner_id=$2 AND kind=$3 AND state='running' AND lease_token=$4 AND lease_until>clock_timestamp()) live", [job.id, job.owner_id, job.kind, job.lease_token])).rows[0]!.live;
      const accepted = apply && proof.outcome !== "unknown" && live && !row.expired && !!await this.current(db, row);
      const observationHash = this.hash([row.id, readId, proof.outcome, accepted, proof.response]);
      await db.query("INSERT INTO customer_attribution_source_observations(id,check_id,owner_id,business_id,read_id,outcome,accepted,response,observation_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [randomUUID(), row.id, row.owner_id, row.business_id, readId, proof.outcome, accepted, proof.response ? JSON.stringify(proof.response) : null, observationHash]);
      if (accepted) await recordEvent(db, row.owner_id, row.business_id, `customer-attribution-source:${row.id}:observed`, "customer_attribution_source_observed",
        proof.outcome === "verified" ? "Подтверждён доступ к прежнему счётчику и двум целям. Связь оплаты с рекламой ещё требует отдельной проверки." : "Доступ к прежним данным не подтверждён. Оплата и история сохранены.", { checkId: row.id, outcome: proof.outcome });
      return { accepted, outcome: proof.outcome };
    });
  }
  async read(owner: string, business: string, id: string) {
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business); const row = await this.row(db, owner, business, id);
      const observations = (await db.query<Saved>("SELECT * FROM customer_attribution_source_observations WHERE check_id=$1 ORDER BY observed_at,id", [row.id])).rows;
      // Reconstruct stable property order after JSONB storage before verifying the HMAC.
      const selected = observations.find(o => o.accepted);
      for (const o of observations) {
        const response = o.response === null ? null : z.object({ counter: z.object({ id: z.number(), status: z.string(), permission: z.string(), site: z.string().nullable(), time_zone_name: z.string().nullable() }),
          goals: z.array(z.object({ id: z.number(), type: z.string(), status: z.string().nullable(), conditionCount: z.number(), conditionType: z.string().nullable(), eventName: z.string().nullable() })) }).parse(o.response);
        if (this.hash([row.id, o.read_id, o.outcome, o.accepted, response]) !== o.observation_hash) throw new DomainError("Результат проверки доступа повреждён.", 409);
      }
      const current = row.fresh && !!await this.current(db, row);
      const verified = current && row.job_state === "succeeded" && selected?.outcome === "verified";
      const state = !current ? "stale" : verified ? "verified" : selected || row.expired || row.job_state === "failed" ? "attention" : "checking";
      return { id: row.id, state, current: verified, observedAt: selected?.observed_at.toISOString() ?? null, historicalOutcome: selected?.outcome ?? observations.at(-1)?.outcome ?? null };
    });
  }
  async schedule(limit = 4) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16) throw new RangeError("Неверный размер очереди проверки доступа");
    const candidates = (await this.pool.query<{ id: string; owner_id: string; business_id: string }>(`SELECT p.id,p.owner_id,p.business_id FROM customer_projections p
      JOIN metrika_connections c ON c.owner_id=p.owner_id AND c.business_id=p.business_id AND c.counter_id=p.counter_id AND c.status='connected'
      JOIN customer_projection_inputs i ON i.id=p.current_input_id
      JOIN businesses b ON b.id=p.business_id AND b.owner_id=p.owner_id
      JOIN customer_ledger_leads l ON l.id=i.lead_id AND l.owner_id=p.owner_id AND l.business_id=p.business_id AND l.customer_id=p.person_id AND NOT l.test_mode
      JOIN customer_history_states h ON h.person_id=p.person_id AND h.owner_id=p.owner_id AND h.business_id=p.business_id AND NOT h.test_mode
      LEFT JOIN LATERAL(SELECT s.* FROM customer_attribution_source_checks s WHERE s.input_id=p.current_input_id ORDER BY created_at DESC,id LIMIT 1) last ON true
      WHERE p.authorized_once AND p.state IN ('uploaded','stale') AND ($2::uuid IS NULL OR p.id>$2::uuid)
        AND l.status='paid' AND l.revision=i.lead_revision AND l.paid_at=i.paid_at
        AND h.classification='new' AND h.revision=i.history_revision AND h.anchor_lead_id=l.id AND h.anchor_paid_at=l.paid_at
        AND b.website=i.source_context->>'website' AND b.analytics_site_version::text=i.source_context->>'siteVersion'
        AND (last.id IS NULL OR last.connection_id<>c.id OR last.token_hash<>encode(sha256(convert_to(c.tokens_envelope,'UTF8')),'hex')
        OR last.token_expires_at IS DISTINCT FROM c.token_expires_at OR last.created_at<=clock_timestamp()-interval '1 hour')
      ORDER BY p.id LIMIT $1`, [limit, this.scheduleCursor])).rows;
    this.scheduleCursor = candidates.length === limit ? candidates.at(-1)!.id : null;
    let prepared = 0;
    for (const p of candidates) { try { await this.prepare(p.owner_id, p.business_id, p.id); prepared++; } catch { /* Invalid history never creates a permission. */ } }
    return prepared;
  }
}
