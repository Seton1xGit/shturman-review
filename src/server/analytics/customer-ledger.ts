import { createHmac, randomUUID } from "node:crypto";
import { Pool, PoolClient } from "pg";
import { z } from "zod";
import { customerChangeCommand, customerLeadView, customerLedgerPeriod, customerLedgerSummary, customerRecordState, type CustomerRecordState, receiveCustomerLead } from "../../lib/customer-ledger";
import { decryptToken, encryptToken } from "../auth/token-crypto";
import { recordEvent } from "../businesses/store";
import { todayInTimeZone } from "../campaigns/budget-plan";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { customerLedgerTokenFingerprint } from "./customer-ledger-source";

type Database = Pool | PoolClient;
type Lead = { id: string; owner_id: string; business_id: string; test_mode: boolean; external_id: string; occurred_at: Date; received_at: Date; status: CustomerRecordState["status"]; customer_id: string | null; paid_at: Date | null; revision: number; latest_change_id: string | null; event_fingerprint: string };
type Change = { id: string; revision: number; kind: "set_status" | "confirm_paid" | "undo"; before_status: CustomerRecordState["status"]; before_customer_id: string | null; before_paid_at: Date | null; after_status: CustomerRecordState["status"]; after_customer_id: string | null; after_paid_at: Date | null; undo_of: string | null; created_at: Date };
const options = z.object({ testMode: z.boolean(), limit: z.number().int().min(1).max(100).default(50), cursor: z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/).nullable().optional() }).strict();
const cursorSchema = z.object({ scope: z.string().max(300), time: z.iso.datetime(), id: z.uuid() }).strict();
function state(row: Lead): CustomerRecordState { return customerRecordState.parse({ status: row.status, customerId: row.customer_id, paidAt: row.paid_at?.toISOString() ?? null }); }
function view(row: Lead) {
  return customerLeadView.parse({ id: row.id, externalId: row.external_id, testMode: row.test_mode, occurredAt: row.occurred_at.toISOString(), receivedAt: row.received_at.toISOString(),
    ...state(row), revision: row.revision, latestChangeId: row.latest_change_id, provenance: "website_reported", attribution: "unknown" });
}
function cursor(value: string | null | undefined, scope: string) {
  if (!value) return null;
  try { const data = cursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8"))); if (data.scope !== scope) throw Error(); return data; }
  catch { throw new DomainError("Не удалось продолжить список. Откройте его сначала."); }
}
function nextCursor(scope: string, time: Date, id: string) { return Buffer.from(JSON.stringify({ scope, time: time.toISOString(), id })).toString("base64url"); }

/** Local evidence supplied by the site and owner. No provider mutation or advertising attribution. */
export class CustomerLedger {
  constructor(private pool: Pool, private encryptionKey: string) {
    encryptToken("validation", "customer-ledger:key-validation", encryptionKey);
  }
  private hash(purpose: string, value: unknown) { return createHmac("sha256", Buffer.from(this.encryptionKey, "base64")).update(JSON.stringify(["customer-ledger:v1", purpose, value])).digest("hex"); }
  private async owned(db: Database, owner: string, business: string, lock = false) {
    z.uuid().parse(business);
    if (!(await db.query(`SELECT id FROM businesses WHERE id=$1 AND owner_id=$2${lock ? " FOR UPDATE" : ""}`, [business, owner])).rowCount) throw new DomainError("Бизнес не найден.", 404);
  }
  private async load(db: Database, owner: string, business: string, id: string): Promise<Lead> {
    z.uuid().parse(id);
    const row = (await db.query<Lead>("SELECT * FROM customer_ledger_leads WHERE id=$1 AND owner_id=$2 AND business_id=$3", [id, owner, business])).rows[0];
    if (!row) throw new DomainError("Обращение не найдено.", 404); return row;
  }
  private async replay(db: PoolClient, owner: string, business: string, operation: string, hash: string) {
    const saved = (await db.query<{ business_id: string; lead_id: string; request_hash: string }>("SELECT business_id,lead_id,request_hash FROM customer_ledger_commands WHERE owner_id=$1 AND operation_id=$2", [owner, operation])).rows[0];
    if (!saved) return null;
    if (saved.business_id !== business || saved.request_hash !== hash) throw new DomainError("Этот номер действия уже использован для другого изменения.", 409);
    return view(await this.load(db, owner, business, saved.lead_id));
  }
  private async remember(db: PoolClient, row: Lead, operation: string, action: string, hash: string) {
    await db.query("INSERT INTO customer_ledger_commands(owner_id,operation_id,business_id,test_mode,lead_id,action,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7)", [row.owner_id, operation, row.business_id, row.test_mode, row.id, action, hash]);
  }
  async receive(owner: string, business: string, input: unknown, guard?: (db: PoolClient) => Promise<void>) {
    const data = receiveCustomerLead.parse(input), { operationId, ...event } = data;
    const hash = this.hash(`command:${owner}:${business}`, { action: "receive", ...data });
    const fingerprint = this.hash(`event:${owner}:${business}`, event);
    return transaction(this.pool, async db => {
      if (guard) await db.query("SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='5s'");
      await this.owned(db, owner, business, true);
      await guard?.(db);
      const replay = await this.replay(db, owner, business, operationId, hash); if (replay) return replay;
      const existing = (await db.query<Lead>("SELECT * FROM customer_ledger_leads WHERE business_id=$1 AND owner_id=$2 AND test_mode=$3 AND external_id=$4", [business, owner, data.testMode, data.externalId])).rows[0];
      if (existing) {
        if (existing.event_fingerprint !== fingerprint) throw new DomainError("Этот номер заявки уже принят с другими данными.", 409);
        await this.remember(db, existing, operationId, "receive", hash); return view(existing);
      }
      const now = (await db.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
      if (Date.parse(data.occurredAt) > now.getTime()) throw new DomainError("Время обращения не может быть в будущем.");
      const source = (await db.query<{ connection_id: string; counter_id: string; tokens_envelope: string; website: string; site_version: string; operation_id: string; goal_id: string; event_name: string }>(`SELECT c.id connection_id,c.counter_id::text,c.tokens_envelope,b.website,b.analytics_site_version site_version,o.id operation_id,o.provider_id::text goal_id,o.request_input->>'eventName' event_name
        FROM businesses b JOIN metrika_connections c ON c.business_id=b.id AND c.owner_id=b.owner_id JOIN analytics_operations o ON o.business_id=b.id AND o.owner_id=b.owner_id AND o.source_id=c.id AND o.website=b.website AND o.target_counter_id=c.counter_id AND o.kind='lead_goal' AND o.state='verified'
        WHERE b.id=$1 AND b.owner_id=$2 AND c.status='connected' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp()) FOR SHARE OF c,o`, [business, owner])).rows[0];
      if (!source || source.event_name !== `shturman_lead_${business.replaceAll("-", "")}`) throw new DomainError("Для новых обращений подключите действующую Метрику и подготовьте цель обращения.", 409);
      const id = randomUUID(), savedSource = { website: source.website, siteVersion: source.site_version, connectionId: source.connection_id, counterId: source.counter_id, goalOperationId: source.operation_id, goalId: source.goal_id, eventName: source.event_name,
        tokenFingerprint: customerLedgerTokenFingerprint(owner, business, source.tokens_envelope, this.encryptionKey) };
      const envelope = encryptToken(JSON.stringify({ clientId: data.clientId ?? null, yclid: data.yclid ?? null }), `customer-ledger:lead:${owner}:${business}:${id}`, this.encryptionKey);
      const row = (await db.query<Lead>("INSERT INTO customer_ledger_leads(id,owner_id,business_id,test_mode,external_id,occurred_at,source,payload_envelope,event_fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *", [id, owner, business, data.testMode, data.externalId, data.occurredAt, JSON.stringify(savedSource), envelope, fingerprint])).rows[0]!;
      await this.remember(db, row, operationId, "receive", hash);
      await recordEvent(db, owner, business, `customer-lead:${id}:received`, "customer_lead_received", data.testMode ? "Принято тестовое обращение. В настоящие результаты оно не входит." : "Сайт сообщил о принятой заявке. Результат и связь с рекламой ещё неизвестны.", { leadId: id, testMode: data.testMode });
      return view(row);
    });
  }
  private async person(db: PoolClient, row: Lead, customer: { id: string } | { reference: string }) {
    if ("id" in customer) {
      if (!(await db.query("SELECT 1 FROM customer_ledger_people WHERE id=$1 AND owner_id=$2 AND business_id=$3 AND test_mode=$4", [customer.id, row.owner_id, row.business_id, row.test_mode])).rowCount) throw new DomainError("Выберите клиента этого бизнеса и режима проверки.", 409);
      return customer.id;
    }
    const digest = this.hash(`person:${row.owner_id}:${row.business_id}:${row.test_mode}`, customer.reference);
    const saved = (await db.query<{ id: string }>("SELECT id FROM customer_ledger_people WHERE owner_id=$1 AND business_id=$2 AND test_mode=$3 AND reference_digest=$4", [row.owner_id, row.business_id, row.test_mode, digest])).rows[0];
    if (saved) return saved.id;
    const id = randomUUID(), envelope = encryptToken(customer.reference, `customer-ledger:person:${row.owner_id}:${row.business_id}:${id}`, this.encryptionKey);
    await db.query("INSERT INTO customer_ledger_people(id,owner_id,business_id,test_mode,reference_digest,reference_envelope) VALUES($1,$2,$3,$4,$5,$6)", [id, row.owner_id, row.business_id, row.test_mode, digest, envelope]); return id;
  }
  async change(owner: string, business: string, input: unknown) {
    const data = customerChangeCommand.parse(input), hash = this.hash(`command:${owner}:${business}`, data);
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business, true);
      const replay = await this.replay(db, owner, business, data.operationId, hash); if (replay) return replay;
      const row = await this.load(db, owner, business, data.leadId);
      if (row.revision !== data.expectedRevision) throw new DomainError("Обращение уже изменилось. Обновите список перед следующим действием.", 409);
      const before = state(row); let after: CustomerRecordState;
      if (data.action === "set_status") after = { status: data.status, customerId: null, paidAt: null };
      else if (data.action === "confirm_paid") {
        const now = (await db.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
        if (Date.parse(data.paidAt) < row.occurred_at.getTime() || Date.parse(data.paidAt) > now.getTime()) throw new DomainError("Укажите прошедшее время оплаты, не раньше обращения.");
        after = { status: "paid", customerId: await this.person(db, row, data.customer), paidAt: data.paidAt };
      } else {
        if (data.changeId !== row.latest_change_id) throw new DomainError("Можно отменить только последнее изменение этого обращения.", 409);
        const previous = (await db.query<Change>("SELECT * FROM customer_ledger_changes WHERE id=$1 AND lead_id=$2 AND owner_id=$3 AND business_id=$4", [data.changeId, row.id, owner, business])).rows[0];
        if (!previous) throw new DomainError("Изменение не найдено.", 404);
        after = { status: previous.before_status, customerId: previous.before_customer_id, paidAt: previous.before_paid_at?.toISOString() ?? null };
      }
      if (JSON.stringify(before) === JSON.stringify(after)) throw new DomainError("Этот результат уже сохранён.", 409);
      const changeId = randomUUID(), next = row.revision + 1;
      await db.query(`INSERT INTO customer_ledger_changes(id,owner_id,business_id,test_mode,lead_id,revision,kind,before_status,before_customer_id,before_paid_at,after_status,after_customer_id,after_paid_at,undo_of)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [changeId, owner, business, row.test_mode, row.id, next, data.action, before.status, before.customerId, before.paidAt, after.status, after.customerId, after.paidAt, data.action === "undo" ? data.changeId : null]);
      const updated = (await db.query<Lead>("UPDATE customer_ledger_leads SET status=$2,customer_id=$3,paid_at=$4,revision=$5,latest_change_id=$6 WHERE id=$1 RETURNING *", [row.id, after.status, after.customerId, after.paidAt, next, changeId])).rows[0]!;
      await this.remember(db, updated, data.operationId, data.action, hash);
      const explanation = data.action === "undo" ? "Владелец отменил последнее изменение обращения. История сохранена." : after.status === "paid" ? "Владелец подтвердил оплату и выбрал постоянного клиента. Связь с рекламой ещё не проверена." : after.status === "booked" ? "Владелец подтвердил запись клиента." : after.status === "lost" ? "Владелец отметил, что обращение не состоялось." : "Владелец вернул обращение к неизвестному результату.";
      await recordEvent(db, owner, business, `customer-change:${changeId}`, "customer_lead_changed", explanation, { leadId: row.id, changeId, from: before.status, to: after.status, testMode: row.test_mode });
      return view(updated);
    });
  }
  async get(owner: string, business: string, id: string) { await this.owned(this.pool, owner, business); return view(await this.load(this.pool, owner, business, id)); }
  async list(owner: string, business: string, input: unknown) {
    const data = options.parse(input), scope = `leads:${business}:${data.testMode}`, after = cursor(data.cursor, scope); await this.owned(this.pool, owner, business);
    const rows = (await this.pool.query<Lead>(`SELECT * FROM customer_ledger_leads WHERE owner_id=$1 AND business_id=$2 AND test_mode=$3 AND ($4::timestamptz IS NULL OR (received_at,id)<($4::timestamptz,$5::uuid)) ORDER BY received_at DESC,id DESC LIMIT $6`, [owner, business, data.testMode, after?.time ?? null, after?.id ?? null, data.limit + 1])).rows;
    const page = rows.slice(0, data.limit), last = page.at(-1);
    return { leads: page.map(view), nextCursor: rows.length > data.limit && last ? nextCursor(scope, last.received_at, last.id) : null };
  }
  async references(owner: string, business: string, testMode: boolean, input: unknown) {
    z.boolean().parse(testMode);
    const ids = [...new Set(z.array(z.uuid().transform(value => value.toLowerCase())).max(201).parse(input))];
    await this.owned(this.pool, owner, business);
    if (!ids.length) return [];
    const rows = (await this.pool.query<{ id: string; reference_envelope: string }>("SELECT id,reference_envelope FROM customer_ledger_people WHERE owner_id=$1 AND business_id=$2 AND test_mode=$3 AND id=ANY($4::uuid[]) ORDER BY id", [owner, business, testMode, ids])).rows;
    if (rows.length !== ids.length) throw new DomainError("Номер клиента не найден в этом бизнесе и режиме.", 404);
    return rows.map(row => ({ id: row.id, reference: decryptToken(row.reference_envelope, `customer-ledger:person:${owner}:${business}:${row.id}`, this.encryptionKey) }));
  }
  async people(owner: string, business: string, input: unknown) {
    const data = options.parse(input), scope = `people:${business}:${data.testMode}`, after = cursor(data.cursor, scope); await this.owned(this.pool, owner, business);
    const rows = (await this.pool.query<{ id: string; reference_envelope: string; created_at: Date }>("SELECT id,reference_envelope,created_at FROM customer_ledger_people WHERE owner_id=$1 AND business_id=$2 AND test_mode=$3 AND ($4::timestamptz IS NULL OR (created_at,id)<($4::timestamptz,$5::uuid)) ORDER BY created_at DESC,id DESC LIMIT $6", [owner, business, data.testMode, after?.time ?? null, after?.id ?? null, data.limit + 1])).rows;
    const page = rows.slice(0, data.limit), last = page.at(-1);
    return { people: page.map(row => ({ id: row.id, reference: decryptToken(row.reference_envelope, `customer-ledger:person:${owner}:${business}:${row.id}`, this.encryptionKey) })), nextCursor: rows.length > data.limit && last ? nextCursor(scope, last.created_at, last.id) : null };
  }
  async history(owner: string, business: string, leadId: string, input: unknown = {}) {
    const data = options.omit({ testMode: true }).parse(input), scope = `history:${business}:${leadId}`; let before: number | null = null;
    await this.get(owner, business, leadId);
    if (data.cursor) {
      try {
        const saved = z.object({ scope: z.string().max(300), revision: z.number().int().min(2).max(2147483647) }).strict().parse(JSON.parse(Buffer.from(data.cursor, "base64url").toString("utf8")));
        if (saved.scope !== scope) throw Error(); before = saved.revision;
      } catch { throw new DomainError("Не удалось продолжить историю. Откройте её сначала."); }
    }
    const rows = (await this.pool.query<Change>("SELECT * FROM customer_ledger_changes WHERE owner_id=$1 AND business_id=$2 AND lead_id=$3 AND ($4::integer IS NULL OR revision<$4) ORDER BY revision DESC LIMIT $5", [owner, business, leadId, before, data.limit + 1])).rows;
    const page = rows.slice(0, data.limit), last = page.at(-1);
    return { changes: page.map(row => ({ id: row.id, revision: row.revision, kind: row.kind, before: customerRecordState.parse({ status: row.before_status, customerId: row.before_customer_id, paidAt: row.before_paid_at?.toISOString() ?? null }), after: customerRecordState.parse({ status: row.after_status, customerId: row.after_customer_id, paidAt: row.after_paid_at?.toISOString() ?? null }), undoOf: row.undo_of, createdAt: row.created_at.toISOString() })), nextCursor: rows.length > data.limit && last ? Buffer.from(JSON.stringify({ scope, revision: last.revision })).toString("base64url") : null };
  }
  async summary(owner: string, business: string, input: unknown) {
    const period = customerLedgerPeriod.parse(input);
    if (period.endsOn > todayInTimeZone("Europe/Moscow")) throw new DomainError("Выберите текущий или прошедший период.");
    await this.owned(this.pool, owner, business);
    const result = (await this.pool.query<{ leads: string; paid_leads: string; confirmed_people: string; new_people: string }>(`WITH owned AS (SELECT * FROM customer_ledger_leads WHERE owner_id=$1 AND business_id=$2 AND test_mode=$3),
      cohort AS (SELECT * FROM owned WHERE occurred_at>=($4::date::timestamp AT TIME ZONE 'Europe/Moscow') AND occurred_at<(($5::date+1)::timestamp AT TIME ZONE 'Europe/Moscow')),
      first_paid AS (SELECT DISTINCT ON(customer_id) customer_id,id FROM owned WHERE status='paid' ORDER BY customer_id,paid_at,id)
      SELECT count(*)::text leads,count(*) FILTER(WHERE c.status='paid')::text paid_leads,count(DISTINCT c.customer_id)::text confirmed_people,
        count(*) FILTER(WHERE f.id IS NOT NULL)::text new_people FROM cohort c LEFT JOIN first_paid f ON f.id=c.id`, [owner, business, period.testMode, period.startsOn, period.endsOn])).rows[0]!;
    return customerLedgerSummary.parse({ ...period, timeZone: "Europe/Moscow", basis: "lead_cohort", leads: result.leads, paidLeads: result.paid_leads, confirmedPeople: result.confirmed_people, newPeople: result.new_people,
      adAttributedCustomers: null, costPerCustomer: null, attributionReason: "attribution_pending", checkedAt: new Date().toISOString() });
  }
}
