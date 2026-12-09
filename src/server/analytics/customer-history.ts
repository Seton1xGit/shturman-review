import { createHmac, randomUUID } from "node:crypto";
import { Pool, PoolClient } from "pg";
import { z } from "zod";
import { customerHistoryCommand, customerHistoryOptions, customerHistoryPage, customerHistoryPerson, customerHistoryScope, type CustomerFirstPayment, type CustomerHistoryPerson, type CustomerHistorySnapshot } from "../../lib/customer-history";
import { encryptToken } from "../auth/token-crypto";
import { recordEvent } from "../businesses/store";
import { transaction } from "../db";
import { DomainError } from "../errors";

type State = { revision: number; classification: CustomerHistorySnapshot["classification"]; anchor_lead_id: string | null; anchor_paid_at: Date | null; latest_change_id: string | null };
type Change = { id: string; revision: number; kind: "set_history" | "undo"; before_classification: State["classification"]; before_lead_id: string | null; before_paid_at: Date | null; after_classification: State["classification"]; after_lead_id: string | null; after_paid_at: Date | null; undo_of: string | null; created_at: Date };
const cursorShape = z.object({ owner: z.string(), business: z.uuid(), person: z.uuid(), testMode: z.boolean(), beforeRevision: z.number().int().positive() }).strict();
function payment(leadId: string | null, paidAt: Date | null): CustomerFirstPayment | null { return leadId && paidAt ? { leadId, paidAt: paidAt.toISOString() } : null; }
function snapshot(row: State): CustomerHistorySnapshot { return { classification: row.classification, firstPayment: payment(row.anchor_lead_id, row.anchor_paid_at) }; }
function view(personId: string, testMode: boolean, row: State | null, firstPayment: CustomerFirstPayment | null, firstLeadExternalId: string | null): CustomerHistoryPerson {
  const revision = row?.revision ?? 0, classification = row?.classification ?? "unknown", recordedFirstPayment = row ? snapshot(row).firstPayment : null;
  const same = JSON.stringify(recordedFirstPayment) === JSON.stringify(firstPayment);
  const applicability = !firstPayment ? "no_payment" : classification === "unknown" ? "unknown" : !same ? "stale" : "confirmed";
  return customerHistoryPerson.parse({ personId, testMode, revision, classification, recordedFirstPayment, firstPayment, firstLeadExternalId, applicability,
    effectiveClassification: applicability === "confirmed" ? classification : "unknown", latestChangeId: row?.latest_change_id ?? null });
}
export class CustomerHistory {
  constructor(private pool: Pool, private encryptionKey: string) { encryptToken("validation", "customer-history:key-validation", encryptionKey); }
  private async owned(db: PoolClient, owner: string, business: string, person: string, testMode: boolean, write: boolean) {
    z.uuid().parse(business);
    if (!(await db.query(`SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR ${write ? "UPDATE" : "SHARE"}`, [business, owner])).rowCount ||
        !(await db.query("SELECT id FROM customer_ledger_people WHERE id=$1 AND owner_id=$2 AND business_id=$3 AND test_mode=$4", [person, owner, business, testMode])).rowCount) throw new DomainError("Клиент этого бизнеса и режима не найден.", 404);
  }
  private async current(db: PoolClient, owner: string, business: string, person: string, testMode: boolean) {
    const state = (await db.query<State>("SELECT * FROM customer_history_states WHERE person_id=$1 AND owner_id=$2 AND business_id=$3 AND test_mode=$4", [person, owner, business, testMode])).rows[0] ?? null;
    const first = (await db.query<{ id: string; paid_at: Date; external_id: string }>("SELECT id,paid_at,external_id FROM customer_ledger_leads WHERE owner_id=$1 AND business_id=$2 AND test_mode=$3 AND customer_id=$4 AND status='paid' ORDER BY paid_at,id LIMIT 1", [owner, business, testMode, person])).rows[0];
    return view(person, testMode, state, first ? payment(first.id, first.paid_at) : null, first?.external_id ?? null);
  }
  async read(owner: string, business: string, input: unknown) {
    const { personId, testMode, ...options } = z.object({ ...customerHistoryScope.shape, ...customerHistoryOptions.shape }).strict().parse(input);
    const { limit, cursor } = customerHistoryOptions.parse(options);
    let beforeRevision: number | null = null;
    if (cursor) {
      try {
        const scope = cursorShape.parse(JSON.parse(Buffer.from(cursor, "base64url").toString()));
        if (scope.owner !== owner || scope.business !== business || scope.person !== personId || scope.testMode !== testMode) throw Error();
        beforeRevision = scope.beforeRevision;
      } catch { throw new DomainError("Страница истории не подходит выбранному клиенту."); }
    }
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business, personId, testMode, false);
      const person = await this.current(db, owner, business, personId, testMode);
      const rows = (await db.query<Change>("SELECT * FROM customer_history_changes WHERE person_id=$1 AND owner_id=$2 AND business_id=$3 AND test_mode=$4 AND ($5::integer IS NULL OR revision<$5) ORDER BY revision DESC LIMIT $6", [personId, owner, business, testMode, beforeRevision, limit + 1])).rows;
      const selected = rows.slice(0, limit), last = selected.at(-1);
      const nextCursor = rows.length > limit && last ? Buffer.from(JSON.stringify({ owner, business, person: personId, testMode, beforeRevision: last.revision })).toString("base64url") : null;
      return customerHistoryPage.parse({ businessId: business, person, changes: selected.map(row => ({ id: row.id, revision: row.revision, kind: row.kind,
        before: { classification: row.before_classification, firstPayment: payment(row.before_lead_id, row.before_paid_at) },
        after: { classification: row.after_classification, firstPayment: payment(row.after_lead_id, row.after_paid_at) }, undoOf: row.undo_of, createdAt: row.created_at.toISOString() })), nextCursor });
    });
  }
  async change(owner: string, business: string, input: unknown) {
    const command = customerHistoryCommand.parse(input);
    const hash = createHmac("sha256", Buffer.from(this.encryptionKey, "base64")).update(JSON.stringify(["customer-history:v1", owner, business, command])).digest("hex");
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business, command.personId, command.testMode, true);
      const saved = (await db.query<{ business_id: string; request_hash: string; reply: unknown }>("SELECT business_id,request_hash,reply FROM customer_history_commands WHERE owner_id=$1 AND operation_id=$2", [owner, command.operationId])).rows[0];
      if (saved) {
        if (saved.business_id !== business || saved.request_hash !== hash) throw new DomainError("Этот номер действия уже использован для другого изменения.", 409);
        return customerHistoryPerson.parse(saved.reply);
      }
      const current = await this.current(db, owner, business, command.personId, command.testMode);
      if (current.revision !== command.expectedRevision || JSON.stringify(current.firstPayment) !== JSON.stringify(command.expectedFirstPayment)) throw new DomainError("История клиента или первая оплата уже изменилась. Обновите данные перед сохранением.", 409);
      const before = { classification: current.classification, firstPayment: current.recordedFirstPayment }; let after: CustomerHistorySnapshot;
      if (command.action === "set_history") {
        if (!current.firstPayment) throw new DomainError("Сначала подтвердите оплату этого клиента.", 409);
        after = { classification: command.classification, firstPayment: current.firstPayment };
      } else {
        if (command.changeId !== current.latestChangeId) throw new DomainError("Можно отменить только последнее изменение истории клиента.", 409);
        const previous = (await db.query<Change>("SELECT * FROM customer_history_changes WHERE id=$1 AND person_id=$2 AND owner_id=$3 AND business_id=$4 AND test_mode=$5", [command.changeId, command.personId, owner, business, command.testMode])).rows[0];
        if (!previous) throw new DomainError("Изменение не найдено.", 404);
        after = { classification: previous.before_classification, firstPayment: payment(previous.before_lead_id, previous.before_paid_at) };
      }
      if (JSON.stringify(before) === JSON.stringify(after)) throw new DomainError("Такая история уже сохранена.", 409);
      const id = randomUUID(), revision = current.revision + 1;
      await db.query(`INSERT INTO customer_history_changes(id,owner_id,business_id,test_mode,person_id,revision,kind,before_classification,before_lead_id,before_paid_at,after_classification,after_lead_id,after_paid_at,undo_of)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [id, owner, business, command.testMode, command.personId, revision, command.action,
        before.classification, before.firstPayment?.leadId ?? null, before.firstPayment?.paidAt ?? null, after.classification, after.firstPayment?.leadId ?? null, after.firstPayment?.paidAt ?? null, command.action === "undo" ? command.changeId : null]);
      await db.query(`INSERT INTO customer_history_states(person_id,owner_id,business_id,test_mode,revision,classification,anchor_lead_id,anchor_paid_at,latest_change_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT(person_id) DO UPDATE SET revision=EXCLUDED.revision,classification=EXCLUDED.classification,anchor_lead_id=EXCLUDED.anchor_lead_id,anchor_paid_at=EXCLUDED.anchor_paid_at,latest_change_id=EXCLUDED.latest_change_id`,
      [command.personId, owner, business, command.testMode, revision, after.classification, after.firstPayment?.leadId ?? null, after.firstPayment?.paidAt ?? null, id]);
      const reply = await this.current(db, owner, business, command.personId, command.testMode);
      await db.query("INSERT INTO customer_history_commands(owner_id,operation_id,business_id,test_mode,person_id,change_id,request_hash,reply) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [owner, command.operationId, business, command.testMode, command.personId, id, hash, JSON.stringify(reply)]);
      await recordEvent(db, owner, business, `customer-history:${id}`, "customer_history_changed", command.action === "undo" ? "Владелец отменил последнее уточнение истории клиента. Оплата сохранена." : "Владелец уточнил, приходил ли клиент раньше. Связь с рекламой ещё не подтверждена.", { personId: command.personId, changeId: id, testMode: command.testMode });
      return reply;
    });
  }
}
