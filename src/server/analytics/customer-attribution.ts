import { createHmac, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import { requireJobLease, type Job } from "../jobs/store";
import { CustomerProjections } from "./customer-projections";
import { customerAttributionPeriod } from "./customer-attribution-plan";

const receipt = z.object({ id: z.string().regex(/^[1-9][0-9]{0,19}$/), create_time: z.iso.datetime({ offset: true }), source_quantity: z.number().int().nonnegative(), line_quantity: z.number().int().nonnegative(), comment: z.string().max(255), type: z.literal("BASIC"), client_id_type: z.enum(["CLIENT_ID", "YCLID"]), status: z.enum(["PREPARED", "UPLOADED", "EXPORTED", "MATCHED", "PROCESSED", "LINKAGE_FAILURE"]) }).strict();
type Row = { id: string; owner_id: string; business_id: string; projection_id: string; input_id: string; attempt_id: string; upload_id: string; context_hash: string; identifier_type: string; job_id: string; state: "waiting" | "processed" | "linkage_failure" | "stale" | "conflict" | "attention"; processed_receipt_id: string | null; paid_at: Date; permitted_at: Date; time_zone: string };
type Source = Awaited<ReturnType<CustomerProjections["attributionSource"]>>;

type Attention = { id: string; reason: "processing_timeout" | "network_failure"; created_at: Date };

async function latestAttention(db: PoolClient, id: string) {
  return (await db.query<Attention>("SELECT id,reason,created_at FROM customer_attribution_attention WHERE check_id=$1 ORDER BY ordinal DESC LIMIT 1", [id])).rows[0] ?? null;
}
async function recordAttention(db: PoolClient, row: { id: string; owner_id: string; business_id: string }) {
  const attention = await latestAttention(db, row.id);
  if (!attention) throw new DomainError("Не найдена причина остановки.", 409);
  await recordEvent(db, row.owner_id, row.business_id, `customer-attribution:${row.id}:attention:${attention.id}`, "customer_attribution_attention",
    attention.reason === "processing_timeout" ? "Метрика не подтвердила обработку за 24 часа. Автоматическое ожидание остановлено; можно повторить проверку без новой отправки оплаты." : "Проверка обработки остановлена после исчерпания попыток. Проверьте подключение и настройки; можно повторить чтение без новой отправки оплаты.", { checkId: row.id, attentionId: attention.id, reason: attention.reason });
}

export async function recoverFailedAttributionChecks(pool: Pool, limit = 4, job?: Pick<Job, "id" | "owner_id">) {
  z.number().int().min(1).max(16).parse(limit);
  const candidates = (await pool.query<{ id: string; owner_id: string; business_id: string }>("SELECT c.id,c.owner_id,c.business_id FROM customer_attribution_checks c JOIN jobs j ON j.id=c.job_id AND j.owner_id=c.owner_id WHERE c.state='waiting' AND j.kind='customer_attribution' AND j.state='failed' AND j.attempts>=j.max_attempts AND ($2::uuid IS NULL OR j.id=$2) AND ($3::text IS NULL OR c.owner_id=$3) ORDER BY c.updated_at,c.id LIMIT $1", [limit, job?.id ?? null, job?.owner_id ?? null])).rows;
  let marked = 0;
  for (const candidate of candidates) marked += await transaction(pool, async db => {
    if (!(await db.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE", [candidate.business_id, candidate.owner_id])).rowCount) return 0;
    const current = (await db.query("SELECT c.id FROM customer_attribution_checks c JOIN jobs j ON j.id=c.job_id AND j.owner_id=c.owner_id WHERE c.id=$1 AND c.owner_id=$2 AND c.business_id=$3 AND c.state='waiting' AND j.kind='customer_attribution' AND j.state='failed' AND j.attempts>=j.max_attempts FOR UPDATE OF c", [candidate.id, candidate.owner_id, candidate.business_id])).rows[0];
    if (!current) return 0;
    await db.query("UPDATE customer_attribution_checks SET state='attention' WHERE id=$1", [candidate.id]);
    await recordAttention(db, candidate); return 1;
  });
  return { inspected: candidates.length, marked };
}

export class CustomerAttribution {
  private readonly projections: CustomerProjections;
  constructor(private readonly pool: Pool, private readonly key: string) { this.projections = new CustomerProjections(pool, key); }
  private hash(value: unknown) { return createHmac("sha256", Buffer.from(this.key, "base64")).update("customer-attribution:v1:").update(JSON.stringify(value)).digest("hex"); }
  private async owned(db: PoolClient, owner: string, business: string) {
    z.uuid().parse(business);
    if (!(await db.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE", [business, owner])).rowCount) throw new DomainError("Бизнес не найден.", 404);
  }
  private async row(db: PoolClient, owner: string, business: string, id: string) {
    const row = (await db.query<Row>("SELECT c.*,i.paid_at,a.permitted_at,i.source_context->>'timeZone' AS time_zone FROM customer_attribution_checks c JOIN customer_projection_inputs i ON i.id=c.input_id JOIN customer_projection_attempts a ON a.id=c.attempt_id WHERE c.id=$1 AND c.owner_id=$2 AND c.business_id=$3 FOR UPDATE OF c", [id, owner, business])).rows[0];
    if (!row) throw new DomainError("Проверка этой оплаты не найдена.", 404); return row;
  }
  private async source(db: PoolClient, row: Row) {
    const source = await this.projections.attributionSource(db, row.owner_id, row.business_id, row.projection_id);
    return source && source.inputId === row.input_id && source.contextHash === row.context_hash && source.uploadId === row.upload_id && source.attemptId === row.attempt_id && source.identifierType === row.identifier_type ? source : null;
  }
  private async view(db: PoolClient, row: Row, source: Source) {
    const current = source !== null && !["stale", "conflict"].includes(row.state);
    let historicalPeriod: ReturnType<typeof customerAttributionPeriod> | null = null;
    if (row.processed_receipt_id) {
      const saved = (await db.query<{ response: z.infer<typeof receipt>; observed_at: Date }>("SELECT response,observed_at FROM customer_attribution_receipts WHERE id=$1 AND check_id=$2", [row.processed_receipt_id, row.id])).rows[0]!;
      historicalPeriod = customerAttributionPeriod({ paidAt: row.paid_at.toISOString(), permittedAt: row.permitted_at.toISOString(), providerCreatedAt: saved.response.create_time, processedObservedAt: saved.observed_at.toISOString(), timeZone: row.time_zone }, new Date());
    }
    const attention = row.state === "attention" ? await latestAttention(db, row.id) : null;
    const deadline = (await db.query<{ deadline_at: Date }>("SELECT customer_attribution_wait_deadline($1) AS deadline_at", [row.id])).rows[0]!.deadline_at;
    return { id: row.id, jobId: row.job_id, state: source ? row.state : "stale" as const, current, period: current && row.state === "processed" ? historicalPeriod : null, historicalPeriod, deadlineAt: deadline.toISOString(), attention: attention ? { id: attention.id, reason: attention.reason, createdAt: attention.created_at.toISOString() } : null, canRetry: Boolean(source && row.state === "attention" && attention) };
  }

  /** A queue may use this only inside its transaction; no credentials leave this method. */
  async planningSourceWithin(db: PoolClient, owner: string, business: string, id: string) {
    await this.owned(db, owner, business);
    const row = await this.row(db, owner, business, z.uuid().parse(id)), source = await this.source(db, row);
    const saved = await this.view(db, row, source);
    return saved.current && saved.state === "processed" && saved.period && source
      ? { period: saved.period, receiptId: row.processed_receipt_id!, inputId: row.input_id, contextHash: row.context_hash, counterId: source.counterId }
      : null;
  }

  /** Private matching identity; never include this in a public response or log. */
  async evidenceSourceWithin(db: PoolClient, owner: string, business: string, id: string) {
    await this.owned(db, owner, business);
    const row = await this.row(db, owner, business, z.uuid().parse(id)), source = await this.source(db, row);
    const saved = await this.view(db, row, source);
    if (!saved.current || saved.state !== "processed" || !saved.period || !source) return null;
    return { period: saved.period, receiptId: row.processed_receipt_id!, inputId: row.input_id, contextHash: row.context_hash,
      counterId: source.counterId, goalId: String(source.goalId), uploadId: source.uploadId, identifier: { type: source.identifierType, value: source.identifierValue } };
  }
  async prepare(owner: string, business: string, projection: string) {
    z.uuid().parse(projection);
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business);
      const source = await this.projections.attributionSource(db, owner, business, projection);
      if (!source) throw new DomainError("Нужна принятая загрузка действующей первой оплаты.", 409);
      const existing = (await db.query<{ id: string }>("SELECT id FROM customer_attribution_checks WHERE input_id=$1", [source.inputId])).rows[0];
      if (existing) return this.view(db, await this.row(db, owner, business, existing.id), source);
      const id = randomUUID(), job = randomUUID();
      await db.query("INSERT INTO customer_attribution_checks(id,owner_id,business_id,projection_id,input_id,attempt_id,upload_id,context_hash,identifier_type,job_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [id, owner, business, projection, source.inputId, source.attemptId, source.uploadId, source.contextHash, source.identifierType, job]);
      await db.query("INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload) VALUES($1,$2,'customer_attribution',$3,$4)", [job, owner, `customer-attribution:${source.inputId}`, JSON.stringify({ businessId: business, checkId: id })]);
      await recordEvent(db, owner, business, `customer-attribution:${id}:prepared`, "customer_attribution_prepared", "Назначена проверка обработки оплаты в Метрике. Связь с рекламой ещё не подтверждена.", { checkId: id });
      return this.view(db, await this.row(db, owner, business, id), source);
    });
  }
  recoverFailures(limit = 4) { return recoverFailedAttributionChecks(this.pool, limit); }

  async retry(owner: string, business: string, id: string, input: unknown) {
    z.uuid().parse(id);
    const command = z.object({ operationId: z.uuid(), attentionId: z.uuid() }).strict().parse(input);
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business); const row = await this.row(db, owner, business, id);
      const previous = (await db.query<{ attention_id: string }>("SELECT attention_id FROM customer_attribution_retry_windows WHERE check_id=$1 AND operation_id=$2", [id, command.operationId])).rows[0];
      const source = await this.source(db, row);
      if (previous) {
        if (previous.attention_id !== command.attentionId) throw new DomainError("Команда повтора уже относится к другой остановке.", 409);
        return this.view(db, row, source);
      }
      const attention = await latestAttention(db, id);
      if (!source || row.state !== "attention" || !attention || attention.id !== command.attentionId) throw new DomainError("Состояние проверки изменилось. Обновите его перед повтором.", 409);
      const window = randomUUID();
      await db.query("INSERT INTO customer_attribution_retry_windows(id,check_id,owner_id,business_id,operation_id,attention_id) VALUES($1,$2,$3,$4,$5,$6)", [window, id, owner, business, command.operationId, command.attentionId]);
      const updated = await db.query("UPDATE jobs SET state='pending',attempts=0,run_after=clock_timestamp(),lease_token=NULL,lease_until=NULL,finished_at=NULL,last_error=NULL WHERE id=$1 AND owner_id=$2 AND kind='customer_attribution' AND state='failed'", [row.job_id, owner]);
      if (updated.rowCount !== 1) throw new DomainError("Задача уже изменилась. Обновите состояние.", 409);
      await db.query("UPDATE customer_attribution_checks SET state='waiting' WHERE id=$1", [id]);
      await recordEvent(db, owner, business, `customer-attribution:${id}:retry:${window}`, "customer_attribution_retry", "Назначено новое окно чтения той же загрузки оплаты. Повторной отправки конверсии нет.", { checkId: id, attentionId: attention.id, windowId: window });
      return this.view(db, await this.row(db, owner, business, id), source);
    });
  }

  async schedule(limit = 4) {
    z.number().int().min(1).max(16).parse(limit);
    const rows = (await this.pool.query<{ owner_id: string; business_id: string; id: string }>("SELECT p.owner_id,p.business_id,p.id FROM customer_projections p WHERE p.state='uploaded' AND customer_projection_input_is_current(p.current_input_id) AND NOT EXISTS(SELECT 1 FROM customer_attribution_checks c WHERE c.input_id=p.current_input_id) ORDER BY p.updated_at,p.id LIMIT $1", [limit])).rows;
    let scheduled = 0;
    for (const row of rows) { try { await this.prepare(row.owner_id, row.business_id, row.id); scheduled++; } catch (error) { if (!(error instanceof DomainError)) throw error; } }
    return { inspected: rows.length, scheduled };
  }
  private async live(db: PoolClient, job: Job) {
    if (job.kind !== "customer_attribution") throw new DomainError("Неверная задача проверки оплаты.", 400);
    const payload = z.object({ businessId: z.uuid(), checkId: z.uuid() }).strict().parse(job.payload);
    await this.owned(db, job.owner_id, payload.businessId); await requireJobLease(db, job);
    const row = await this.row(db, job.owner_id, payload.businessId, payload.checkId);
    if (row.job_id !== job.id) throw new DomainError("Задача относится к другой проверке.", 409);
    const source = await this.source(db, row); await requireJobLease(db, job); return { row, source };
  }
  private async settle(db: PoolClient, row: Row, source: Source, canPublish: boolean) {
    if (["stale", "conflict"].includes(row.state)) return;
    if (!source) { await db.query("UPDATE customer_attribution_checks SET state='stale' WHERE id=$1", [row.id]); return; }
    const facts = (await db.query<{ dates: number; processed: boolean; failed: boolean }>("SELECT count(DISTINCT response->>'create_time')::int AS dates,coalesce(bool_or(response->>'status'='PROCESSED'),false) AS processed,coalesce(bool_or(response->>'status'='LINKAGE_FAILURE'),false) AS failed FROM customer_attribution_receipts WHERE check_id=$1 AND kind='verified'", [row.id])).rows[0]!;
    if (facts.dates > 1 || (facts.processed && facts.failed)) { await db.query("UPDATE customer_attribution_checks SET state='conflict' WHERE id=$1", [row.id]); return; }
    if (!canPublish || row.state !== "waiting") return;
    if (facts.processed) {
      const first = (await db.query<{ id: string }>("SELECT id FROM customer_attribution_receipts WHERE check_id=$1 AND kind='verified' AND response->>'status'='PROCESSED' ORDER BY observed_at,id LIMIT 1", [row.id])).rows[0]!;
      await db.query("UPDATE customer_attribution_checks SET state='processed',processed_receipt_id=$2 WHERE id=$1", [row.id, first.id]);
      await recordEvent(db, row.owner_id, row.business_id, `customer-attribution:${row.id}:processed`, "customer_attribution_processed", "Метрика обработала загрузку оплаты. Подготовлен период проверки; связь с рекламой ещё не подтверждена.", { checkId: row.id });
    } else if (facts.failed) await db.query("UPDATE customer_attribution_checks SET state='linkage_failure' WHERE id=$1", [row.id]);
  }
  async preflight(job: Job) {
    return transaction(this.pool, async db => {
      const { row, source } = await this.live(db, job); await this.settle(db, row, source, true); await requireJobLease(db, job);
      let current = await this.row(db, row.owner_id, row.business_id, row.id);
      if (source && current.state === "waiting") {
        const expired = (await db.query<{ expired: boolean }>("SELECT customer_attribution_wait_deadline($1)<=clock_timestamp() AS expired", [row.id])).rows[0]!.expired;
        if (expired) {
          await db.query("UPDATE customer_attribution_checks SET state='attention' WHERE id=$1", [row.id]);
          await recordAttention(db, row); current = await this.row(db, row.owner_id, row.business_id, row.id);
        }
      }
      if (current.state === "attention") {
        await db.query("UPDATE jobs SET state='failed',finished_at=clock_timestamp(),lease_token=NULL,lease_until=NULL,last_error='Проверка остановлена. Нужен явный повтор чтения без новой отправки оплаты.' WHERE id=$1 AND owner_id=$2 AND state='running' AND lease_token=$3", [job.id, job.owner_id, job.lease_token]);
        return { kind: "attention" as const };
      }
      await requireJobLease(db, job);
      if (!source || current.state !== "waiting") return { kind: "done" as const };
      return { kind: "ready" as const, ...source, checkId: row.id };
    });
  }
  async allowRead(job: Job) {
    return transaction(this.pool, async db => {
      const { row, source } = await this.live(db, job);
      if (!source || row.state !== "waiting") throw new DomainError("Проверка загрузки больше не разрешена.", 409);
      if (!(await db.query<{ valid: boolean }>("SELECT customer_attribution_wait_deadline($1)>clock_timestamp() AS valid", [row.id])).rows[0]!.valid) throw new DomainError("Срок ожидания истёк. Нужен явный повтор проверки.", 409);
      const previous = (await db.query<{ id: string }>("SELECT id FROM customer_attribution_reads WHERE check_id=$1 AND lease_token=$2", [row.id, job.lease_token])).rows[0];
      if (previous) return previous;
      const id = randomUUID();
      await db.query("INSERT INTO customer_attribution_reads(id,check_id,owner_id,business_id,job_id,lease_token) VALUES($1,$2,$3,$4,$5,$6)", [id, row.id, row.owner_id, row.business_id, job.id, job.lease_token]);
      await requireJobLease(db, job); return { id };
    });
  }
  async observe(owner: string, business: string, readId: string, input: unknown, publish = true) {
    z.uuid().parse(readId);
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business);
      const permit = (await db.query<{ check_id: string; lease_token: string }>("SELECT check_id,lease_token FROM customer_attribution_reads WHERE id=$1 AND owner_id=$2 AND business_id=$3", [readId, owner, business])).rows[0];
      if (!permit) throw new DomainError("Разрешённое чтение этого бизнеса не найдено.", 404);
      const row = await this.row(db, owner, business, permit.check_id), parsed = receipt.safeParse(input);
      const saved = (await db.query<{ comment: string }>("SELECT comment FROM customer_projection_inputs WHERE id=$1", [row.input_id])).rows[0]!;
      const data = parsed.success ? { ...parsed.data, create_time: new Date(parsed.data.create_time).toISOString() } : null;
      const accepted = data !== null && data.id === row.upload_id && data.comment === saved.comment && data.client_id_type === row.identifier_type && data.source_quantity === 1 && data.line_quantity === 1 && Date.parse(data.create_time) >= row.permitted_at.getTime() - 60000 && Date.parse(data.create_time) <= row.permitted_at.getTime() + 120000;
      const kind = accepted ? "verified" : input === null ? "unknown" : "invalid", response = accepted ? data : null;
      await db.query("INSERT INTO customer_attribution_receipts(id,check_id,owner_id,business_id,read_id,kind,response,response_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(check_id,response_hash) DO NOTHING", [randomUUID(), row.id, owner, business, readId, kind, response ? JSON.stringify(response) : null, this.hash([readId, kind, response])]);
      const source = await this.source(db, row);
      const live = (await db.query("SELECT id FROM jobs WHERE id=$1 AND state='running' AND lease_token=$2 AND lease_until>clock_timestamp() FOR UPDATE", [row.job_id, permit.lease_token])).rowCount === 1;
      await this.settle(db, row, source, live && publish);
      const updated = await this.row(db, owner, business, row.id);
      if (!live && accepted && data?.status === "PROCESSED" && source && updated.state === "waiting") await db.query("UPDATE jobs SET state='pending',attempts=0,run_after=clock_timestamp(),lease_token=NULL,lease_until=NULL,finished_at=NULL WHERE id=$1 AND state IN ('failed','succeeded')", [row.job_id]);
      return { accepted, ...await this.view(db, updated, source) };
    });
  }
  async read(owner: string, business: string, id: string) {
    z.uuid().parse(id);
    return transaction(this.pool, async db => { await this.owned(db, owner, business); const row = await this.row(db, owner, business, id); return this.view(db, row, await this.source(db, row)); });
  }
}
