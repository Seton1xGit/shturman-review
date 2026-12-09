import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { parseRubles, planIncrease } from "../budgeting/money";
import { businessInput, budgetInput, type BusinessInput, type BudgetInput } from "./schema";

export type Business = { id: string; name: string; services: string; city: string; website: string; offer: string };
export type BudgetPlan = { id: string; business_id: string; limit_kopecks: string; reserved_kopecks: string; settled_kopecks: string; starts_on: string; ends_on: string; status: string };
export type AuditEvent = { id: string; explanation: string; kind: string; created_at: Date };

export async function recordEvent(client: PoolClient, owner: string, business: string | null, key: string, kind: string, explanation: string, details: object = {}) {
  await client.query("INSERT INTO audit_events(id,owner_id,business_id,event_key,kind,explanation,details) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(owner_id,event_key) DO NOTHING", [randomUUID(), owner, business, key, kind, explanation, JSON.stringify(details)]);
}

export async function createBusiness(pool: Pool, owner: string, input: BusinessInput): Promise<Business> {
  const data = businessInput.parse(input);
  return transaction(pool, async client => {
    const result = await client.query<Business>("INSERT INTO businesses(id,owner_id,name,services,city,website,offer) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO NOTHING RETURNING id,name,services,city,website,offer", [data.id, owner, data.name, data.services, data.city, data.website, data.offer]);
    if (!result.rows[0]) {
      const old = await client.query<Business>("SELECT id,name,services,city,website,offer FROM businesses WHERE id=$1 AND owner_id=$2", [data.id, owner]);
      const existing = old.rows[0];
      if (!existing || Object.entries(data).some(([key, value]) => existing[key as keyof Business] !== value)) throw new DomainError("Эта операция уже использована для других данных", 409);
      return existing;
    }
    await recordEvent(client, owner, data.id, `business:${data.id}`, "business_created", "Описание бизнеса сохранено. Реклама ещё не запускалась.");
    return result.rows[0];
  });
}

export async function createBudget(pool: Pool, owner: string, businessId: string, input: BudgetInput): Promise<string> {
  const data = budgetInput.parse(input);
  let amount: bigint;
  try { amount = parseRubles(data.amountRubles); } catch { throw new DomainError("Укажите сумму с точностью до копейки"); }
  if (amount <= 0n) throw new DomainError("Бюджет должен быть больше нуля");
  return transaction(pool, async client => {
    const business = await client.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE", [businessId, owner]);
    if (!business.rowCount) throw new DomainError("Бизнес не найден", 404);
    const overlap = await client.query("SELECT id FROM budget_plans WHERE business_id=$1 AND owner_id=$2 AND id<>$3 AND status<>'closed' AND starts_on<=$4 AND ends_on>=$5", [businessId, owner, data.id, data.endsOn, data.startsOn]);
    if (overlap.rowCount) throw new DomainError("На этот период уже сохранён бюджет. Сначала завершите прежний период.", 409);
    const inserted = await client.query("INSERT INTO budget_plans(id,business_id,owner_id,limit_kopecks,starts_on,ends_on) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING RETURNING id", [data.id, businessId, owner, amount.toString(), data.startsOn, data.endsOn]);
    if (!inserted.rowCount) {
      const previous = await client.query("SELECT id FROM budget_plans WHERE id=$1 AND owner_id=$2 AND business_id=$3 AND limit_kopecks=$4 AND starts_on=$5 AND ends_on=$6", [data.id, owner, businessId, amount.toString(), data.startsOn, data.endsOn]);
      if (!previous.rowCount) throw new DomainError("Эта операция уже использована для другого бюджета", 409);
      return data.id;
    }
    await recordEvent(client, owner, businessId, `budget:${data.id}`, "budget_created", "Бюджет на период сохранён. Средства пока не распределены, показы не разрешены.", { planId: data.id, limitKopecks: amount.toString(), startsOn: data.startsOn, endsOn: data.endsOn });
    await client.query("INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload) VALUES($1,$2,'budget_review',$3,$4)", [randomUUID(), owner, `budget:${data.id}`, JSON.stringify({ planId: data.id })]);
    return data.id;
  });
}

/** Internal reservation operation. No HTTP endpoint exposes arbitrary allocation. */
export async function reserveBudget(pool: Pool, owner: string, planId: string, reservationId: string, amount: bigint): Promise<void> {
  if (amount <= 0n) throw new DomainError("Сумма резерва должна быть больше нуля");
  await transaction(pool, client => reserveBudgetInTransaction(client, owner, planId, reservationId, amount));
}

/** Internal operation: the caller must provide a client inside an active transaction. */
export async function reserveBudgetInTransaction(client: PoolClient, owner: string, planId: string, reservationId: string, amount: bigint): Promise<void> {
  if (amount <= 0n) throw new DomainError("Сумма резерва должна быть больше нуля");
  const result = await client.query<BudgetPlan & { owner_id: string }>("SELECT * FROM budget_plans WHERE id=$1 AND owner_id=$2 FOR UPDATE", [planId, owner]);
  const plan = result.rows[0];
  if (!plan) throw new DomainError("Бюджет не найден", 404);
  const existing = await client.query<{ plan_id: string; amount_kopecks: string; released_at: Date | null }>("SELECT plan_id,amount_kopecks,released_at FROM budget_reservations WHERE id=$1", [reservationId]);
  if (existing.rows[0]) {
    if (existing.rows[0].released_at) throw new DomainError("Освобождённый резерв нельзя выделить повторно. Нужна новая операция.", 409);
    if (existing.rows[0].plan_id === planId && BigInt(existing.rows[0].amount_kopecks) === amount) return;
    throw new DomainError("Эта операция уже использована для другого резерва", 409);
  }
  const reserved = planIncrease({ limit: BigInt(plan.limit_kopecks), reserved: BigInt(plan.reserved_kopecks), settled: BigInt(plan.settled_kopecks) }, amount);
  await client.query("INSERT INTO budget_reservations(id,plan_id,amount_kopecks) VALUES($1,$2,$3)", [reservationId, planId, amount.toString()]);
  await client.query("UPDATE budget_plans SET reserved_kopecks=$1 WHERE id=$2", [reserved.toString(), planId]);
  await recordEvent(client, owner, plan.business_id, `reserve:${reservationId}`, "budget_reserved", "Часть бюджета зарезервирована. Это ограничение возможного расхода, а не подтверждённое списание.", { planId, amountKopecks: amount.toString() });
}

export async function ownerOverview(pool: Pool, owner: string) {
  // Single snapshot keeps displayed businesses, budgets and history mutually consistent.
  return transaction(pool, async client => {
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const businesses = await client.query<Business>("SELECT id,name,services,city,website,offer FROM businesses WHERE owner_id=$1 ORDER BY created_at,id", [owner]);
    const budgets = await client.query<BudgetPlan>("SELECT id,business_id,limit_kopecks,reserved_kopecks,settled_kopecks,to_char(starts_on,'YYYY-MM-DD') starts_on,to_char(ends_on,'YYYY-MM-DD') ends_on,status FROM budget_plans WHERE owner_id=$1 ORDER BY created_at DESC,id", [owner]);
    const history = await client.query<AuditEvent>("SELECT id,explanation,kind,created_at FROM audit_events WHERE owner_id=$1 ORDER BY created_at DESC,id LIMIT 50", [owner]);
    return { businesses: businesses.rows, budgets: budgets.rows, history: history.rows };
  });
}
