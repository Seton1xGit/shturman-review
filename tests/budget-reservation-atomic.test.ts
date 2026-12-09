import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { transaction } from "../src/server/db";
import { createBudget, createBusiness, reserveBudget, reserveBudgetInTransaction } from "../src/server/businesses/store";

const owner = `atomic-budget-${randomUUID()}`, outsider = `atomic-budget-outsider-${randomUUID()}`;
let pool: Pool;
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test") || connectionString === process.env.DATABASE_URL) throw Error("Нужна отдельная тестовая база");
  pool = new Pool({ connectionString, max: 5 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
  for (const id of [owner, outsider]) await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,false,now(),now())', [id, "Atomic budget fixture", `${id}@example.test`]);
});
afterAll(async () => {
  if (pool) {
    await pool.query('DELETE FROM "user" WHERE id=ANY($1)', [[owner, outsider]]);
    await pool.end();
  }
});

async function fixture() {
  const businessId = randomUUID(), planId = randomUUID(), reservationId = randomUUID();
  await createBusiness(pool, owner, { id: businessId, name: "Тестовая студия", services: "Йога для начинающих", city: "Екатеринбург", website: "https://example.test", offer: "Запись на занятие" });
  await createBudget(pool, owner, businessId, { id: planId, amountRubles: "100", startsOn: "2030-01-01", endsOn: "2030-01-07" });
  return { businessId, planId, reservationId };
}
async function ledger(planId: string) {
  return (await pool.query<{ reserved: string; settled: string; reservations: string; events: string }>(`SELECT reserved_kopecks::text reserved,settled_kopecks::text settled,
    (SELECT count(*)::text FROM budget_reservations r WHERE r.plan_id=p.id) reservations,
    (SELECT count(*)::text FROM audit_events e WHERE e.owner_id=p.owner_id AND e.kind='budget_reserved' AND e.details->>'planId'=p.id::text) events
    FROM budget_plans p WHERE id=$1`, [planId])).rows[0];
}

describe("Резерв бюджета в общей транзакции", () => {
  it("откатывает резерв, историю и соседнюю запись при ошибке после резерва", async () => {
    const { businessId, planId, reservationId } = await fixture();
    await expect(transaction(pool, async client => {
      await reserveBudgetInTransaction(client, owner, planId, reservationId, 7000n);
      await client.query("UPDATE businesses SET offer='Изменение внутри отменённой операции' WHERE id=$1", [businessId]);
      throw new Error("После резерва план не сохранился");
    })).rejects.toThrow("После резерва план не сохранился");
    expect(await ledger(planId)).toEqual({ reserved: "0", settled: "0", reservations: "0", events: "0" });
    expect((await pool.query("SELECT offer FROM businesses WHERE id=$1", [businessId])).rows[0].offer).toBe("Запись на занятие");
    // A rolled-back operation does not consume its retry key.
    await transaction(pool, client => reserveBudgetInTransaction(client, owner, planId, reservationId, 7000n));
    expect(await ledger(planId)).toEqual({ reserved: "7000", settled: "0", reservations: "1", events: "1" });
  });
  it("сохраняет резерв и соседнюю запись только вместе", async () => {
    const { businessId, planId, reservationId } = await fixture();
    await transaction(pool, async client => {
      await reserveBudgetInTransaction(client, owner, planId, reservationId, 10000n);
      await client.query("UPDATE businesses SET offer='Совместно сохранённый план' WHERE id=$1", [businessId]);
    });
    expect(await ledger(planId)).toEqual({ reserved: "10000", settled: "0", reservations: "1", events: "1" });
    expect((await pool.query("SELECT offer FROM businesses WHERE id=$1", [businessId])).rows[0].offer).toBe("Совместно сохранённый план");
  });
  it("не выделяет весь бюджет двум одновременным операциям", async () => {
    const { planId } = await fixture();
    const results = await Promise.allSettled([randomUUID(), randomUUID()].map(id => transaction(pool, client => reserveBudgetInTransaction(client, owner, planId, id, 10000n))));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect(await ledger(planId)).toEqual({ reserved: "10000", settled: "0", reservations: "1", events: "1" });
  });
  it("одновременный повтор одного номера создаёт только один резерв", async () => {
    const { planId, reservationId } = await fixture();
    await Promise.all([1, 2, 3].map(() => transaction(pool, client => reserveBudgetInTransaction(client, owner, planId, reservationId, 7000n))));
    expect(await ledger(planId)).toEqual({ reserved: "7000", settled: "0", reservations: "1", events: "1" });
  });
  it("совместим с повтором через прежнюю функцию", async () => {
    const { planId, reservationId } = await fixture();
    await transaction(pool, client => reserveBudgetInTransaction(client, owner, planId, reservationId, 7000n));
    await reserveBudget(pool, owner, planId, reservationId, 7000n);
    expect(await ledger(planId)).toEqual({ reserved: "7000", settled: "0", reservations: "1", events: "1" });
  });
  it("не меняет сумму прежнего резерва при повторе", async () => {
    const { planId, reservationId } = await fixture();
    await reserveBudget(pool, owner, planId, reservationId, 7000n);
    await expect(transaction(pool, client => reserveBudgetInTransaction(client, owner, planId, reservationId, 6000n))).rejects.toMatchObject({ status: 409 });
    expect(await ledger(planId)).toEqual({ reserved: "7000", settled: "0", reservations: "1", events: "1" });
  });
  it("не выделяет уже потраченные деньги", async () => {
    const { planId, reservationId } = await fixture();
    await pool.query("UPDATE budget_plans SET settled_kopecks=5000 WHERE id=$1", [planId]);
    await expect(transaction(pool, client => reserveBudgetInTransaction(client, owner, planId, reservationId, 5001n))).rejects.toThrow();
    expect(await ledger(planId)).toEqual({ reserved: "0", settled: "5000", reservations: "0", events: "0" });
  });
  it("не даёт чужому владельцу зарезервировать бюджет", async () => {
    const { planId, reservationId } = await fixture();
    await expect(transaction(pool, client => reserveBudgetInTransaction(client, outsider, planId, reservationId, 1n))).rejects.toMatchObject({ status: 404 });
    expect(await ledger(planId)).toEqual({ reserved: "0", settled: "0", reservations: "0", events: "0" });
  });
  it.each([0n, -1n])("не создаёт неположительный резерв %s", async amount => {
    const { planId, reservationId } = await fixture();
    await expect(transaction(pool, client => reserveBudgetInTransaction(client, owner, planId, reservationId, amount))).rejects.toThrow();
    expect(await ledger(planId)).toEqual({ reserved: "0", settled: "0", reservations: "0", events: "0" });
  });
});
