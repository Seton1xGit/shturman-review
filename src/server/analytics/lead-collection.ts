import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Pool, PoolClient } from "pg";
import { z } from "zod";
import { collectionAcknowledgement, collectionCommand, collectionEvent, collectionSourceView } from "../../lib/lead-collection";
import { decryptToken, encryptToken } from "../auth/token-crypto";
import { recordEvent } from "../businesses/store";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { leadTrackerCode } from "./lead-tracker-code";
import { CustomerLedger } from "./customer-ledger";
import { leadOperationId } from "./lead-operation-id";

type Database = Pool | PoolClient;
type Context = { website: string; siteVersion: string; connectionId: string; counterId: string; goalOperationId: string; goalId: string; eventName: string; tokenDigest: string; expiresAt: string | null };
type Source = { id: string; owner_id: string; business_id: string; test_mode: boolean; origin: string; state: "active" | "disabled"; context_hash: string; context_data: Context; key_digest: string; key_envelope: string; created_at: Date };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const unavailable = () => new DomainError("Источник обращений изменился или отключён. Получите код установки заново.", 409);

/** A public website message is never proof of payment or advertising attribution. */
export class LeadCollection {
  private appOrigin: string;
  constructor(private pool: Pool, private encryptionKey: string, appURL: string) {
    encryptToken("validation", "lead-collection:key-validation", encryptionKey);
    const url = new URL(appURL);
    if (url.username || url.password || !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)))) throw new DomainError("Проверьте защищённый адрес сервиса.", 503);
    this.appOrigin = url.origin;
  }
  private async owned(db: Database, owner: string, business: string, lock = false) {
    z.uuid().parse(business);
    if (!(await db.query(`SELECT id FROM businesses WHERE id=$1 AND owner_id=$2${lock ? " FOR UPDATE" : ""}`, [business, owner])).rowCount) throw new DomainError("Бизнес не найден.", 404);
  }
  private async context(db: Database, owner: string, business: string, lock = false): Promise<Context | null> {
    const row = (await db.query<{ website: string; analytics_site_version: string; connection_id: string; counter_id: string; tokens_envelope: string; token_expires_at: Date | null; operation_id: string; goal_id: string; event_name: string }>(`SELECT b.website,b.analytics_site_version,c.id connection_id,c.counter_id::text,c.tokens_envelope,c.token_expires_at,o.id operation_id,o.provider_id::text goal_id,o.request_input->>'eventName' event_name
      FROM businesses b JOIN metrika_connections c ON c.business_id=b.id AND c.owner_id=b.owner_id JOIN analytics_operations o ON o.business_id=b.id AND o.owner_id=b.owner_id AND o.source_id=c.id AND o.website=b.website AND o.target_counter_id=c.counter_id AND o.kind='lead_goal' AND o.state='verified'
      WHERE b.id=$1 AND b.owner_id=$2 AND c.status='connected' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp())${lock ? " FOR SHARE OF c,o" : ""}`, [business, owner])).rows[0];
    if (!row || row.event_name !== `shturman_lead_${business.replaceAll("-", "")}`) return null;
    return { website: row.website, siteVersion: row.analytics_site_version, connectionId: row.connection_id, counterId: row.counter_id, goalOperationId: row.operation_id, goalId: row.goal_id, eventName: row.event_name, tokenDigest: digest(row.tokens_envelope), expiresAt: row.token_expires_at?.toISOString() ?? null };
  }
  private async source(db: Database, id: string, owner?: string, business?: string) {
    z.uuid().parse(id);
    const row = (await db.query<Source>("SELECT * FROM lead_collection_sources WHERE id=$1 AND ($2::text IS NULL OR owner_id=$2) AND ($3::uuid IS NULL OR business_id=$3)", [id, owner ?? null, business ?? null])).rows[0];
    if (!row) throw new DomainError("Источник обращений не найден.", 404); return row;
  }
  private async view(db: Database, row: Source) {
    const current = row.state === "active" ? await this.context(db, row.owner_id, row.business_id) : null;
    return collectionSourceView.parse({ id: row.id, businessId: row.business_id, testMode: row.test_mode, origin: row.origin,
      state: row.state === "disabled" ? "disabled" : current && digest(JSON.stringify(current)) === row.context_hash ? "active" : "stale", createdAt: row.created_at.toISOString() });
  }
  async configure(owner: string, input: unknown) {
    const data = collectionCommand.parse(input), requestHash = digest(JSON.stringify(data));
    return transaction(this.pool, async db => {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`lead-collection:${owner}:${data.operationId}`]);
      await this.owned(db, owner, data.businessId, true);
      const previous = (await db.query<{ business_id: string; source_id: string; request_hash: string }>("SELECT business_id,source_id,request_hash FROM lead_collection_commands WHERE owner_id=$1 AND operation_id=$2", [owner, data.operationId])).rows[0];
      if (previous) {
        if (previous.business_id !== data.businessId || previous.request_hash !== requestHash) throw new DomainError("Этот номер действия уже использован для другой настройки.", 409);
        return this.view(db, await this.source(db, previous.source_id, owner, data.businessId));
      }
      let row: Source;
      if (data.action === "disable") {
        row = await this.source(db, data.sourceId, owner, data.businessId);
        row = (await db.query<Source>("UPDATE lead_collection_sources SET state='disabled' WHERE id=$1 RETURNING *", [row.id])).rows[0]!;
      } else {
        const context = await this.context(db, owner, data.businessId, true); if (!context) throw unavailable();
        const url = new URL(context.website);
        if (url.username || url.password || !(url.protocol === "https:" || (data.testMode && url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)))) throw new DomainError("Для настоящих обращений нужен сайт с HTTPS. Локальный HTTP доступен только для проверки.", 409);
        await db.query("UPDATE lead_collection_sources SET state='disabled' WHERE business_id=$1 AND owner_id=$2 AND test_mode=$3 AND state='active'", [data.businessId, owner, data.testMode]);
        const id = randomUUID(), publicKey = randomBytes(32).toString("base64url");
        const envelope = encryptToken(publicKey, `lead-collection:key:${owner}:${data.businessId}:${id}`, this.encryptionKey);
        row = (await db.query<Source>("INSERT INTO lead_collection_sources(id,owner_id,business_id,test_mode,origin,context_hash,context_data,key_digest,key_envelope) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *", [id, owner, data.businessId, data.testMode, url.origin, digest(JSON.stringify(context)), JSON.stringify(context), digest(publicKey), envelope])).rows[0]!;
      }
      await db.query("INSERT INTO lead_collection_commands(owner_id,operation_id,business_id,source_id,request_hash) VALUES($1,$2,$3,$4,$5)", [owner, data.operationId, data.businessId, row.id, requestHash]);
      await recordEvent(db, owner, data.businessId, `lead-source:${data.operationId}`, "lead_collection_changed", data.action === "enable" ? "Подготовлен новый код приёма заявок. Прежний код этого режима отключён. Сообщения сайта ещё не доказывают оплату или связь с рекламой." : "Владелец отключил этот код приёма заявок. Сохранённые обращения остались в истории.", { sourceId: row.id, testMode: row.test_mode, action: data.action });
      return this.view(db, row);
    });
  }
  async get(owner: string, business: string, testMode: boolean) {
    z.boolean().parse(testMode); await this.owned(this.pool, owner, business);
    const row = (await this.pool.query<Source>("SELECT * FROM lead_collection_sources WHERE owner_id=$1 AND business_id=$2 AND test_mode=$3 ORDER BY sequence DESC LIMIT 1", [owner, business, testMode])).rows[0];
    return row ? this.view(this.pool, row) : null;
  }
  async installation(owner: string, business: string, id: string) {
    await this.owned(this.pool, owner, business); const row = await this.source(this.pool, id, owner, business);
    if ((await this.view(this.pool, row)).state !== "active") throw unavailable();
    const installation = { businessId: row.business_id, sourceId: row.id, origin: row.origin, testMode: row.test_mode, endpoint: `${this.appOrigin}/api/collect/leads?source=${row.id}`,
      publicKey: decryptToken(row.key_envelope, `lead-collection:key:${owner}:${business}:${id}`, this.encryptionKey), counterId: row.context_data.counterId, eventName: row.context_data.eventName };
    return { ...installation, code: leadTrackerCode(installation) };
  }
  private validate(row: Source, context: Context | null, origin: string) {
    if (row.state !== "active" || !context || digest(JSON.stringify(context)) !== row.context_hash) throw unavailable();
    if (origin !== row.origin) throw new DomainError("Этот сайт не подключён к источнику обращений.", 403);
  }
  async preflight(id: string, origin: string) {
    const row = await this.source(this.pool, id); this.validate(row, await this.context(this.pool, row.owner_id, row.business_id), origin); return { origin: row.origin };
  }
  private async quota(db: PoolClient, row: Source, externalId: string) {
    const existing = (await db.query("SELECT 1 FROM customer_ledger_leads WHERE owner_id=$1 AND business_id=$2 AND test_mode=$3 AND external_id=$4", [row.owner_id, row.business_id, row.test_mode, externalId])).rowCount;
    const now = (await db.query<{ window_start: Date; day: string }>("SELECT date_trunc('minute',t.now) window_start,(t.now AT TIME ZONE 'Europe/Moscow')::date::text AS day FROM (SELECT clock_timestamp() now) t")).rows[0]!;
    const old = (await db.query<{ window_start: Date; window_count: number; day: string; day_count: number }>("SELECT window_start,window_count,day::text,day_count FROM lead_collection_limits WHERE business_id=$1 AND owner_id=$2 AND test_mode=$3", [row.business_id, row.owner_id, row.test_mode])).rows[0];
    const sameWindow = old && old.window_start.getTime() >= now.window_start.getTime(), sameDay = old && old.day >= now.day;
    const windowCount = (sameWindow ? old.window_count : 0) + 1, dayCount = (sameDay ? old.day_count : 0) + (existing ? 0 : 1);
    if (windowCount > 120 || dayCount > 500) throw new DomainError("Лимит приёма обращений достигнут. Повторите отправку позже с тем же номером заявки.", 429);
    await db.query("INSERT INTO lead_collection_limits(business_id,owner_id,test_mode,window_start,window_count,day,day_count) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(business_id,test_mode) DO UPDATE SET window_start=EXCLUDED.window_start,window_count=EXCLUDED.window_count,day=EXCLUDED.day,day_count=EXCLUDED.day_count", [row.business_id, row.owner_id, row.test_mode, sameWindow ? old.window_start : now.window_start, windowCount, sameDay ? old.day : now.day, dayCount]);
    return !existing;
  }
  async accept(id: string, publicKey: string, origin: string, input: unknown, onCommitted?: (firstReceipt: boolean) => void) {
    const data = collectionEvent.parse(input), initial = await this.source(this.pool, id);
    if (!/^[A-Za-z0-9_-]{43}$/.test(publicKey) || !timingSafeEqual(Buffer.from(digest(publicKey), "hex"), Buffer.from(initial.key_digest, "hex"))) throw new DomainError("Проверьте код подключения обращений.", 403);
    let firstReceipt = false;
    await new CustomerLedger(this.pool, this.encryptionKey).receive(initial.owner_id, initial.business_id, { operationId: leadOperationId(initial.owner_id, initial.business_id, initial.test_mode, data.externalId), testMode: initial.test_mode, ...data }, async db => {
      const row = (await db.query<Source>("SELECT * FROM lead_collection_sources WHERE id=$1 AND owner_id=$2 AND business_id=$3 FOR SHARE", [id, initial.owner_id, initial.business_id])).rows[0];
      if (!row) throw unavailable();
      this.validate(row, await this.context(db, row.owner_id, row.business_id, true), origin);
      if (row.key_digest !== initial.key_digest) throw unavailable();
      firstReceipt = await this.quota(db, row, data.externalId);
    }).catch(error => { if (["55P03", "57014"].includes((error as { code?: string }).code ?? "")) throw new DomainError("Приём обращений временно занят. Повторите с тем же номером заявки.", 503); throw error; });
    onCommitted?.(firstReceipt);
    return collectionAcknowledgement.parse({ accepted: true, externalId: data.externalId, testMode: initial.test_mode, provenance: "website_reported" });
  }
}
