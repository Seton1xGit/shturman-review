import { createHash, createHmac, randomUUID } from "node:crypto";
import { Pool, PoolClient } from "pg";
import { z } from "zod";
import { decryptToken } from "../auth/token-crypto";
import { openMetrikaLogPart, sealMetrikaLogPart } from "./metrika-log-part-crypto";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import { requireJobLease, type Job } from "../jobs/store";
import { metrikaLogPlan } from "../integrations/metrika-logs";
import { parseMetrikaLogData } from "../integrations/metrika-log-data";
import { validateMetrikaToken } from "../integrations/metrika";

const command = z.object({ id: z.uuid(), day: z.iso.date(), source: z.enum(["hits", "visits"]), refresh: z.boolean().default(false) }).strict();
const partSchema = z.object({ partNumber: z.number().int().min(0).max(9999), bytes: z.number().int().min(0).max(8388608) }).strict();
const providerId = z.string().regex(/^[1-9][0-9]{0,19}$/).refine(value => BigInt(value) <= 18446744073709551615n);
const recordSchema = z.object({ counterId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), requestId: providerId, day: z.iso.date(), timeZone: z.string().min(1).max(100), source: z.enum(["hits", "visits"]),
  status: z.enum(["created", "canceled", "processed", "cleaned_by_user", "cleaned_automatically_as_too_old", "processing_failed", "awaiting_retry"]), size: z.number().int().min(0).max(16777216), parts: z.array(partSchema).max(100), reportedSize: z.literal(0).optional(),
}).strict().refine(value => (value.reportedSize === undefined || (value.status === "processed" && value.size > 0)) && new Set(value.parts.map(p => p.partNumber)).size === value.parts.length && (value.status !== "processed" || value.parts.reduce((sum, p) => sum + p.bytes, 0) === value.size));
export type MetrikaLogRecord = z.infer<typeof recordSchema>;
type Plan = ReturnType<typeof metrikaLogPlan> & { attribution: "AUTOMATIC" };
type SourceContext = { sourceId: string; connectionVersion: string; counterId: string; website: string; siteVersion: string; timeZone: string; tokenHash: string; expiresAt: string | null };
type Source = { context: SourceContext; hash: string; envelope: string };
type Row = { id: string; owner_id: string; business_id: string; source_context: SourceContext; source_hash: string; slot_hash: string; generation: number; counter_id: string; day: string; source: "hits" | "visits"; plan: Plan; job_id: string; state: "prepared" | "creating" | "unknown" | "processing" | "reading" | "complete" | "rejected" | "stale" | "conflict"; request_id: string | null; expected_parts: Array<z.infer<typeof partSchema>> | null; completed_at: Date | null; row_count: number | null; cleanup_state: "pending" | "unknown" | "cleaned" };
const view = (row: Row) => ({ id: row.id, jobId: row.job_id, state: row.state, requestId: row.request_id, day: row.day, source: row.source, counterId: Number(row.counter_id), generation: row.generation, rowCount: row.row_count, completedAt: row.completed_at?.toISOString() ?? null, cleanupState: row.cleanup_state });

/** Durable ownership, completeness and publication. This class never performs HTTP. */
export class MetrikaLogSnapshots {
  constructor(private pool: Pool, private key: string) {
    if (Buffer.from(key, "base64").length !== 32) throw new DomainError("Хранилище выгрузок не настроено.", 503);
  }
  private hash(value: unknown) { return createHmac("sha256", Buffer.from(this.key, "base64")).update(JSON.stringify(["metrika-log-snapshot:v1", value])).digest("hex"); }
  private async owned(db: PoolClient, owner: string, business: string) {
    z.uuid().parse(business);
    if (!(await db.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE", [business, owner])).rowCount) throw new DomainError("Бизнес не найден.", 404);
  }
  private async source(db: PoolClient, owner: string, business: string): Promise<Source | null> {
    const row = (await db.query<{ id: string; connection_version: string; counter_id: string; website: string; site_version: string; time_zone_name: string; tokens_envelope: string; token_expires_at: Date | null }>(`SELECT c.id,c.id::text connection_version,c.counter_id::text,b.website,b.analytics_site_version::text site_version,c.time_zone_name,c.tokens_envelope,c.token_expires_at
      FROM businesses b JOIN metrika_connections c ON c.business_id=b.id AND c.owner_id=b.owner_id WHERE b.id=$1 AND b.owner_id=$2 AND c.status='connected'
      AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp()) FOR SHARE OF c`, [business, owner])).rows[0];
    if (!row) return null;
    const context: SourceContext = { sourceId: row.id, connectionVersion: row.connection_version, counterId: row.counter_id, website: row.website, siteVersion: row.site_version, timeZone: row.time_zone_name, tokenHash: createHash("sha256").update(row.tokens_envelope).digest("hex"), expiresAt: row.token_expires_at?.toISOString() ?? null };
    return { context, hash: this.hash([owner, business, context]), envelope: row.tokens_envelope };
  }

  /** Metadata only; keep the caller's business lock and transaction. */
  async sourceWithin(db: PoolClient, owner: string, business: string) {
    await this.owned(db, owner, business);
    const source = await this.source(db, owner, business);
    return source ? { context: source.context, hash: source.hash } : null;
  }
  private plan(source: Source, input: { day: string; source: "hits" | "visits" }) { return { ...metrikaLogPlan({ ...input, timeZone: source.context.timeZone }, new Date()), attribution: "AUTOMATIC" as const }; }
  private slot(owner: string, business: string, source: Source, plan: Plan) { return this.hash([owner, business, source.hash, plan]); }
  private async row(db: PoolClient, owner: string, business: string, id: string) {
    const row = (await db.query<Row>("SELECT e.*,e.day::text AS day FROM metrika_log_exports e WHERE id=$1 AND owner_id=$2 AND business_id=$3 FOR UPDATE", [z.uuid().parse(id), owner, business])).rows[0];
    if (!row) throw new DomainError("Выгрузка этого бизнеса не найдена.", 404); return row;
  }
  private async live(db: PoolClient, job: Job, checkSource = true) {
    if (job.kind !== "metrika_log_snapshot") throw new DomainError("Неверная задача выгрузки.", 400);
    const input = z.object({ businessId: z.uuid(), exportId: z.uuid() }).strict().parse(job.payload);
    await this.owned(db, job.owner_id, input.businessId);
    const row = await this.row(db, job.owner_id, input.businessId, input.exportId);
    if (row.job_id !== job.id) throw new DomainError("Задача относится к другому снимку.", 409);
    await requireJobLease(db, job);
    const source = await this.source(db, row.owner_id, row.business_id);
    if (checkSource && (!source || source.hash !== row.source_hash)) throw new DomainError("Подключение выгрузки изменилось.", 409);
    await requireJobLease(db, job); return { row, source };
  }
  private checked(row: Row, input: unknown, bindRequest = true) {
    const value = recordSchema.parse(input);
    if (value.counterId !== Number(row.counter_id) || value.day !== row.day || value.source !== row.source || value.timeZone !== row.plan.timeZone || (bindRequest && row.request_id && value.requestId !== row.request_id)) throw new DomainError("Ответ не относится к собственной выгрузке.", 409);
    return value;
  }
  private async state(db: PoolClient, row: Row, state: Row["state"]) {
    if (row.state === state) return;
    await db.query("UPDATE metrika_log_exports SET state=$2 WHERE id=$1", [row.id, state]); row.state = state;
  }
  private async observation(db: PoolClient, row: Row, kind: "create" | "clean" | "read", attempt: string | null, value: MetrikaLogRecord | null) {
    await db.query("INSERT INTO metrika_log_export_observations(id,export_id,owner_id,business_id,attempt_id,kind,response,observation_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(export_id,observation_hash) DO NOTHING", [randomUUID(), row.id, row.owner_id, row.business_id, attempt, kind, value ? JSON.stringify(value) : null, this.hash([row.id, kind, attempt, value])]);
  }
  async prepare(owner: string, business: string, input: unknown) {
    return transaction(this.pool, db => this.prepareWithin(db, owner, business, input));
  }
  /** The caller owns commit/rollback; no nested pool transaction. */
  async prepareWithin(db: PoolClient, owner: string, business: string, input: unknown) {
    const value = command.parse(input);
      await this.owned(db, owner, business); const source = await this.source(db, owner, business);
      if (!source) throw new DomainError("Подключите действующий счётчик Метрики.", 409);
      const plan = this.plan(source, { day: value.day, source: value.source }), slot = this.slot(owner, business, source, plan);
      const used = (await db.query<Row>("SELECT e.*,e.day::text AS day FROM metrika_log_exports e WHERE id=$1", [value.id])).rows[0];
      if (used) {
        if (used.owner_id !== owner || used.business_id !== business || used.slot_hash !== slot) throw new DomainError("Номер выгрузки уже использован для другого плана.", 409);
        return view(used);
      }
      const active = (await db.query<Row>("SELECT e.*,e.day::text AS day FROM metrika_log_exports e WHERE owner_id=$1 AND business_id=$2 AND counter_id=$3 AND day=$4 AND source=$5 AND state NOT IN ('complete','rejected','stale','conflict') LIMIT 1", [owner, business, source.context.counterId, value.day, value.source])).rows[0];
      if (active) {
        if (active.source_hash !== source.hash) throw new DomainError("Прежний запрос ещё не сверён после изменения подключения.", 409);
        return view(active);
      }
      const previous = (await db.query<Row>("SELECT e.*,e.day::text AS day FROM metrika_log_exports e WHERE owner_id=$1 AND business_id=$2 AND slot_hash=$3 ORDER BY generation DESC LIMIT 1", [owner, business, slot])).rows[0];
      if (previous && !value.refresh) return view(previous);
      const job = randomUUID();
      await db.query("INSERT INTO metrika_log_exports(id,owner_id,business_id,source_context,source_hash,slot_hash,generation,counter_id,day,source,plan,job_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)", [value.id, owner, business, JSON.stringify(source.context), source.hash, slot, (previous?.generation ?? 0) + 1, source.context.counterId, value.day, value.source, JSON.stringify(plan), job]);
      await db.query("INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload) VALUES($1,$2,'metrika_log_snapshot',$3,$4)", [job, owner, `metrika-log-export:${value.id}`, JSON.stringify({ businessId: business, exportId: value.id })]);
      await recordEvent(db, owner, business, `metrika-log:${value.id}:prepared`, "metrika_log_prepared", "Подготовлена проверка данных Метрики. Связь оплат с рекламой ещё не подтверждена.", { exportId: value.id, day: value.day, source: value.source });
      return view(await this.row(db, owner, business, value.id));
  }
  async preflight(job: Job) {
    return transaction(this.pool, async db => {
      const { row, source } = await this.live(db, job, false);
      if (!source || source.hash !== row.source_hash) {
        if (!["stale", "conflict", "rejected"].includes(row.state)) await this.state(db, row, "stale");
        return { kind: "stop" as const };
      }
      if (["stale", "conflict", "rejected"].includes(row.state) || row.cleanup_state === "cleaned") return { kind: "stop" as const };
      if (["creating", "unknown"].includes(row.state) && !row.request_id) { await this.state(db, row, "unknown"); return { kind: "stop" as const }; }
      const token = z.object({ accessToken: z.string() }).parse(JSON.parse(decryptToken(source.envelope, `${row.owner_id}:metrika:${row.business_id}:tokens:${source.context.sourceId}`, this.key))).accessToken;
      validateMetrikaToken(token);
      const storedParts = (await db.query<{ partNumber: number; bytes: number; providerBytes: number; sha256: string }>('SELECT part_number AS "partNumber",bytes,provider_bytes AS "providerBytes",sha256 FROM metrika_log_parts WHERE export_id=$1 ORDER BY part_number', [row.id])).rows;
      return { kind: row.state === "prepared" ? "create" as const : "read" as const, ...view(row), token, website: source.context.website, plan: { day: row.day, source: row.source, timeZone: row.plan.timeZone }, storedParts };
    });
  }
  private async permit(job: Job, kind: "create" | "clean") {
    return transaction(this.pool, async db => {
      const { row } = await this.live(db, job);
      if ((kind === "create" && row.state !== "prepared") || (kind === "clean" && (row.state !== "complete" || !row.completed_at || !row.request_id || row.cleanup_state !== "pending"))) throw new DomainError("Для этого запроса нет разрешённого действия.", 409);
      const id = randomUUID();
      await db.query("INSERT INTO metrika_log_export_attempts(id,export_id,owner_id,business_id,kind,job_id,lease_token) VALUES($1,$2,$3,$4,$5,$6,$7)", [id, row.id, row.owner_id, row.business_id, kind, job.id, job.lease_token]);
      if (kind === "create") await this.state(db, row, "creating"); else await db.query("UPDATE metrika_log_exports SET cleanup_state='unknown' WHERE id=$1", [row.id]);
      await requireJobLease(db, job); return { id };
    });
  }
  async allowCreate(job: Job) { return this.permit(job, "create"); }
  async allowClean(job: Job) { return this.permit(job, "clean"); }
  private async attempt(db: PoolClient, owner: string, business: string, id: string, kind: "create" | "clean") {
    await this.owned(db, owner, business);
    const found = (await db.query<{ export_id: string }>("SELECT export_id FROM metrika_log_export_attempts WHERE id=$1 AND owner_id=$2 AND business_id=$3 AND kind=$4", [z.uuid().parse(id), owner, business, kind])).rows[0];
    if (!found) throw new DomainError("Собственное разрешение запроса не найдено.", 404);
    return this.row(db, owner, business, found.export_id);
  }
  async observeCreate(owner: string, business: string, attempt: string, input: unknown) {
    return transaction(this.pool, async db => {
      const row = await this.attempt(db, owner, business, attempt, "create"), value = input === null ? null : this.checked(row, input, false);
      await this.observation(db, row, "create", attempt, value);
      const source = await this.source(db, owner, business), stale = !source || source.hash !== row.source_hash;
      if (value && row.request_id && value.requestId !== row.request_id) { await this.state(db, row, "conflict"); return view(row); }
      if (value && !row.request_id) { await db.query("UPDATE metrika_log_exports SET request_id=$2 WHERE id=$1", [row.id, value.requestId]); row.request_id = value.requestId; }
      if (stale && !["stale", "conflict", "rejected"].includes(row.state)) await this.state(db, row, "stale");
      else if (["creating", "unknown"].includes(row.state)) await this.state(db, row, !value ? "unknown" : ["canceled", "processing_failed"].includes(value.status) ? "rejected" : "processing");
      if (value && !stale && row.state === "processing") await db.query("UPDATE jobs SET state='pending',attempts=0,run_after=GREATEST(run_after,clock_timestamp()),finished_at=NULL,last_error=NULL,lease_token=NULL,lease_until=NULL WHERE id=$1 AND owner_id=$2 AND state IN ('failed','succeeded')", [row.job_id, owner]);
      return view(row);
    });
  }
  async observeClean(owner: string, business: string, attempt: string, input: unknown) {
    return transaction(this.pool, async db => {
      const row = await this.attempt(db, owner, business, attempt, "clean"), value = input === null ? null : this.checked(row, input);
      if (value && !["cleaned_by_user", "cleaned_automatically_as_too_old"].includes(value.status)) throw new DomainError("Очистка собственного запроса не подтверждена.", 409);
      await this.observation(db, row, "clean", attempt, value);
      await db.query("UPDATE metrika_log_exports SET cleanup_state=$2 WHERE id=$1", [row.id, value ? "cleaned" : row.cleanup_state === "cleaned" ? "cleaned" : "unknown"]);
      return view(await this.row(db, owner, business, row.id));
    });
  }
  async acceptManifest(job: Job, input: unknown) {
    return transaction(this.pool, async db => {
      const { row } = await this.live(db, job), value = this.checked(row, input);
      if (!row.request_id || value.requestId !== row.request_id) throw new DomainError("Номер собственной выгрузки ещё не подтверждён.", 409);
      await this.observation(db, row, "read", null, value);
      if (["cleaned_by_user", "cleaned_automatically_as_too_old"].includes(value.status)) {
        if (!row.completed_at) await this.state(db, row, "conflict"); else await db.query("UPDATE metrika_log_exports SET cleanup_state='cleaned' WHERE id=$1", [row.id]);
      } else if (["canceled", "processing_failed"].includes(value.status)) {
        await this.state(db, row, row.completed_at ? "conflict" : "rejected");
      } else if (value.status === "processed") {
        const parts = [...value.parts].sort((a,b) => a.partNumber-b.partNumber);
        if (row.cleanup_state === "cleaned" || (row.expected_parts && (row.expected_parts.length !== parts.length || !row.expected_parts.every(old => parts.some(part => part.partNumber === old.partNumber && part.bytes === old.bytes))))) await this.state(db, row, "conflict");
        else {
          if (!row.expected_parts) await db.query("UPDATE metrika_log_exports SET expected_parts=$2 WHERE id=$1", [row.id, JSON.stringify(parts)]);
          if (row.state === "processing") await this.state(db, row, "reading");
          if (row.completed_at && row.cleanup_state === "unknown") await db.query("UPDATE metrika_log_exports SET cleanup_state='pending' WHERE id=$1", [row.id]);
        }
      }
      await requireJobLease(db, job); return view(await this.row(db, row.owner_id, row.business_id, row.id));
    });
  }
  async savePart(job: Job, input: unknown) {
    const value = z.object({ partNumber: partSchema.shape.partNumber, bytes: z.number().int().min(1).max(8388608), providerBytes: partSchema.shape.bytes, sha256: z.string().regex(/^[0-9a-f]{64}$/), text: z.string().min(1) }).strict().parse(input);
    const raw = Buffer.from(value.text, "utf8");
    if (raw.byteLength !== value.bytes || createHash("sha256").update(raw).digest("hex") !== value.sha256) throw new DomainError("Размер или содержимое части не совпадают.", 409);
    const result = await transaction(this.pool, async db => {
      const { row } = await this.live(db, job), expected = row.expected_parts?.find(p => p.partNumber === value.partNumber);
      if (!expected || expected.bytes !== value.providerBytes || !["reading", "complete"].includes(row.state)) throw new DomainError("Часть не входит в подтверждённую выгрузку.", 409);
      const data = parseMetrikaLogData(raw, { counterId: Number(row.counter_id), day: row.day, source: row.source, timeZone: row.plan.timeZone });
      if (value.bytes !== value.providerBytes && Buffer.byteLength(value.text.slice(value.text.indexOf("\n") + 1)) !== value.providerBytes) throw new DomainError("Размер части не подтверждён площадкой.", 409);
      const old = (await db.query<{ sha256: string }>("SELECT sha256 FROM metrika_log_parts WHERE export_id=$1 AND part_number=$2", [row.id, value.partNumber])).rows[0];
      if (old) { if (old.sha256 === value.sha256) return { error: null }; await this.state(db, row, "conflict"); return { error: "Содержимое уже сохранённой части изменилось." }; }
      if (row.state !== "reading") throw new DomainError("Завершённый снимок нельзя дополнять.", 409);
      const keys = data.rows.map(item => this.hash([row.owner_id, row.business_id, row.id, item.kind, item.kind === "hit" ? item.watchId : item.visitId]));
      if (keys.length && (await db.query("SELECT 1 FROM metrika_log_row_keys WHERE export_id=$1 AND row_key=ANY($2::text[]) LIMIT 1", [row.id, keys])).rowCount) { await this.state(db, row, "conflict"); return { error: "В разных частях повторяются одни и те же события." }; }
      const totals = (await db.query<{ bytes: string; rows: string; parts: string }>("SELECT COALESCE(sum(bytes),0)::text bytes,COALESCE(sum(row_count),0)::text rows,count(*)::text parts FROM metrika_log_parts WHERE export_id=$1", [row.id])).rows[0]!;
      if (Number(totals.bytes) + value.bytes > 67108864 || Number(totals.rows) + data.rowCount > 100000 || Number(totals.parts) >= 100) throw new DomainError("Выгрузка превышает предел обработки сервиса.", 409);
      const envelope = sealMetrikaLogPart(raw, `metrika-log:part:${row.owner_id}:${row.business_id}:${row.id}:${value.partNumber}`, this.key);
      await db.query("INSERT INTO metrika_log_parts(export_id,owner_id,business_id,part_number,bytes,provider_bytes,sha256,row_count,payload_envelope) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)", [row.id, row.owner_id, row.business_id, value.partNumber, value.bytes, value.providerBytes, value.sha256, data.rowCount, envelope]);
      if (keys.length) await db.query("INSERT INTO metrika_log_row_keys(export_id,part_number,owner_id,business_id,row_key) SELECT $1,$2,$3,$4,unnest($5::text[])", [row.id, value.partNumber, row.owner_id, row.business_id, keys]);
      await db.query("UPDATE metrika_log_exports SET updated_at=clock_timestamp() WHERE id=$1", [row.id]); await requireJobLease(db, job); return { error: null };
    });
    if (result.error) throw new DomainError(result.error, 409);
  }
  async publish(job: Job) {
    return transaction(this.pool, async db => {
      const { row } = await this.live(db, job);
      if (row.state !== "reading" || !row.expected_parts || !row.request_id) throw new DomainError("Полный снимок ещё не подготовлен.", 409);
      const parts = (await db.query<{ part_number: number; provider_bytes: number; row_count: number }>("SELECT part_number,provider_bytes,row_count FROM metrika_log_parts WHERE export_id=$1", [row.id])).rows;
      if (parts.length !== row.expected_parts.length || !row.expected_parts.every(p => parts.some(s => s.part_number === p.partNumber && s.provider_bytes === p.bytes))) throw new DomainError("Получены ещё не все части выгрузки.", 409);
      const count = parts.reduce((sum, p) => sum + p.row_count, 0);
      await db.query("UPDATE metrika_log_exports SET state='complete',completed_at=clock_timestamp(),row_count=$2 WHERE id=$1", [row.id, count]);
      await db.query("INSERT INTO metrika_log_current(owner_id,business_id,slot_hash,export_id) VALUES($1,$2,$3,$4) ON CONFLICT(owner_id,business_id,slot_hash) DO UPDATE SET export_id=EXCLUDED.export_id", [row.owner_id, row.business_id, row.slot_hash, row.id]);
      await recordEvent(db, row.owner_id, row.business_id, `metrika-log:${row.id}:complete`, "metrika_log_complete", "Полные данные Метрики сохранены. Связь оплат с рекламой ещё проверяется.", { exportId: row.id, rowCount: count, day: row.day, source: row.source });
      await requireJobLease(db, job); return view(await this.row(db, row.owner_id, row.business_id, row.id));
    });
  }
  async read(owner: string, business: string, id: string) {
    return transaction(this.pool, async db => { await this.owned(db, owner, business); return view(await this.row(db, owner, business, id)); });
  }
  private async currentRow(db: PoolClient, owner: string, business: string, input: unknown) {
    await this.owned(db, owner, business); const value = z.object({ day: z.iso.date(), source: z.enum(["hits", "visits"]) }).strict().parse(input), source = await this.source(db, owner, business);
    if (!source) return null;
    const slot = this.slot(owner, business, source, this.plan(source, value));
    return (await db.query<Row>("SELECT e.*,e.day::text AS day FROM metrika_log_current c JOIN metrika_log_exports e ON e.id=c.export_id AND e.owner_id=c.owner_id AND e.business_id=c.business_id WHERE c.owner_id=$1 AND c.business_id=$2 AND c.slot_hash=$3 AND e.state='complete'", [owner, business, slot])).rows[0] ?? null;
  }
  async current(owner: string, business: string, input: unknown) {
    return transaction(this.pool, async db => { const row = await this.currentRow(db, owner, business, input); return row ? view(row) : null; });
  }
  async readPart(owner: string, business: string, id: string, part: number) {
    return transaction(this.pool, db => this.readPartWithin(db, owner, business, id, part));
  }

  async readPartWithin(db: PoolClient, owner: string, business: string, id: string, part: number) {
    z.number().int().min(0).max(9999).parse(part);
    await this.owned(db, owner, business); const row = await this.row(db, owner, business, id), current = await this.currentRow(db, owner, business, { day: row.day, source: row.source });
    if (current?.id !== id) throw new DomainError("Актуальный полный снимок не найден.", 404);
    const saved = (await db.query<{ payload_envelope: string; sha256: string }>("SELECT payload_envelope,sha256 FROM metrika_log_parts WHERE export_id=$1 AND part_number=$2", [id, part])).rows[0];
    if (!saved) throw new DomainError("Часть снимка не найдена.", 404);
    const raw = openMetrikaLogPart(saved.payload_envelope, `metrika-log:part:${owner}:${business}:${id}:${part}`, this.key);
    if (createHash("sha256").update(raw).digest("hex") !== saved.sha256) throw new DomainError("Сохранённая часть не прошла проверку.", 409);
    return parseMetrikaLogData(raw, { counterId: Number(row.counter_id), day: row.day, timeZone: row.plan.timeZone, source: row.source });
  }
}
