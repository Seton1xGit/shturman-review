import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { CustomerLedger } from "../src/server/analytics/customer-ledger";
import { CustomerHistory } from "../src/server/analytics/customer-history";
import { CustomerProjections } from "../src/server/analytics/customer-projections";
import { leadCollectionFixture } from "./helpers/lead-collection-fixture";

const key = Buffer.alloc(32, 38).toString("base64"), owners: string[] = [], paidAt = "2026-11-29T11:00:00.123Z";
let pool: Pool;
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: url, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 60000);
afterAll(async () => { if (pool) { for (const owner of owners) await pool.query('DELETE FROM "user" WHERE id=$1', [owner]); await pool.end(); } });

async function fixture(testMode = false, confirmed = true) {
  const f = await leadCollectionFixture(pool, owners), ledger = new CustomerLedger(pool, key), history = new CustomerHistory(pool, key);
  const lead = await ledger.receive(f.owner, f.business, { operationId: randomUUID(), externalId: randomUUID(), testMode, occurredAt: "2026-11-29T10:00:00.000Z", clientId: "9007199254740993" });
  const paid = await ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt, customer: { reference: "customer-1" } });
  const personId = paid.customerId!;
  if (confirmed) await history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId, testMode, classification: "new", expectedRevision: 0, expectedFirstPayment: { leadId: paid.id, paidAt } });
  await pool.query("INSERT INTO analytics_operations(id,business_id,owner_id,kind,source_id,website,target_counter_id,request_input,request_payload,request_hash,state,claim_token,source_token_hash,may_have_applied,provider_id,reason) VALUES($1,$2,$3,'paid_goal',$4,$5,81,$6,'{}',$7,'verified',$8,$7,true,103,'verified')", [randomUUID(), f.business, f.owner, f.connection, f.origin, JSON.stringify({ eventName: `shturman_first_paid_${f.business.replaceAll("-", "")}` }), "0".repeat(64), randomUUID()]);
  const service = new CustomerProjections(pool, key), input = { personId, testMode };
  return { ...f, ledger, history, paid, personId, testMode, service, input };
}
async function prepared(f: Awaited<ReturnType<typeof fixture>>) {
  const result = await f.service.prepare(f.owner, f.business, f.input);
  if (result.state === "not_eligible") throw Error("Expected prepared projection");
  return result;
}

it("сохраняет зашифрованный снимок и задачу одной транзакцией", async () => {
  const f = await fixture(), result = await prepared(f);
  expect(result).toEqual(expect.objectContaining({ state: "prepared", generation: 1, revision: 1 }));
  const row = (await pool.query("SELECT i.payload_envelope,j.kind,j.payload FROM customer_projection_inputs i JOIN jobs j ON j.id=i.job_id WHERE i.id=$1", [result.inputId])).rows[0];
  expect(row.kind).toBe("customer_projection"); expect(row.payload).toEqual({ projectionId: result.id, inputId: result.inputId });
  expect(row.payload_envelope).not.toContain("9007199254740993");
});
it("две конкурентные подготовки не создают повторного клиента или задачи", async () => {
  const f = await fixture(), [first, second] = await Promise.all([prepared(f), prepared(f)]);
  expect(first).toEqual(second);
  expect((await pool.query("SELECT count(*)::text n FROM customer_projection_inputs WHERE projection_id=$1", [first.id])).rows[0].n).toBe("1");
});
it("не отправляет тестовые оплаты в настоящий счётчик", async () => {
  const f = await fixture(true); expect(await f.service.prepare(f.owner, f.business, f.input)).toEqual({ state: "not_eligible", reason: "test" });
  expect((await pool.query("SELECT count(*)::text n FROM customer_projections WHERE business_id=$1", [f.business])).rows[0].n).toBe("0");
});
it("ждёт подтверждения истории владельцем", async () => {
  const f = await fixture(false, false); expect(await f.service.prepare(f.owner, f.business, f.input)).toEqual({ state: "not_eligible", reason: "unconfirmed" });
});
it("отмена перед отправкой не позволяет старой задаче остаться активной", async () => {
  const f = await fixture(), first = await prepared(f);
  await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1", [f.business]);
  expect(await f.service.recheck(f.owner, f.business, first.id)).toEqual(expect.objectContaining({ state: "canceled", revision: 2 }));
  expect((await pool.query("SELECT state FROM jobs WHERE id=$1", [first.jobId])).rows[0].state).toBe("succeeded");
  expect(await f.service.recheck(f.owner, f.business, first.id)).toEqual(expect.objectContaining({ state: "canceled", revision: 2 }));
});
it("после исправления оплаты создаёт новый неизменный снимок того же намерения", async () => {
  const f = await fixture(), first = await prepared(f), nextPaidAt = "2026-11-29T12:00:00.456Z";
  await f.ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: f.paid.id, expectedRevision: f.paid.revision, paidAt: nextPaidAt, customer: { id: f.personId } });
  expect((await f.service.recheck(f.owner, f.business, first.id)).state).toBe("canceled");
  await f.history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId: f.personId, testMode: false, classification: "new", expectedRevision: 1, expectedFirstPayment: { leadId: f.paid.id, paidAt: nextPaidAt } });
  const second = await prepared(f);
  expect(second).toEqual(expect.objectContaining({ id: first.id, generation: 2, state: "prepared", revision: 3 }));
  expect(second.inputId).not.toBe(first.inputId); expect(second.jobId).not.toBe(first.jobId);
  expect((await pool.query("SELECT count(*)::text n FROM customer_projection_inputs WHERE projection_id=$1", [first.id])).rows[0].n).toBe("2");
});
it("не даёт чужому владельцу читать или готовить передачу", async () => {
  const f = await fixture(), first = await prepared(f);
  await expect(f.service.prepare(randomUUID(), f.business, f.input)).rejects.toThrow();
  await expect(f.service.recheck(randomUUID(), f.business, first.id)).rejects.toThrow();
});
it("ошибка записи истории откатывает намерение, снимок и задачу", async () => {
  const f = await fixture(), name = `projection_fail_${randomUUID().replaceAll("-", "")}`;
  await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id=\x27${f.owner}\x27 AND NEW.kind=\x27customer_projection_prepared\x27 THEN RAISE EXCEPTION \x27Expected projection fixture failure\x27; END IF; RETURN NEW; END $$`);
  try {
    await pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${name}()`);
    await expect(prepared(f)).rejects.toThrow("Expected projection fixture failure");
    const counts = (await pool.query("SELECT (SELECT count(*)::text FROM customer_projections WHERE business_id=$1) p,(SELECT count(*)::text FROM customer_projection_inputs WHERE business_id=$1) i,(SELECT count(*)::text FROM customer_projection_changes WHERE business_id=$1) c,(SELECT count(*)::text FROM jobs WHERE owner_id=$2 AND kind=\x27customer_projection\x27) j", [f.business, f.owner])).rows[0];
    expect(counts).toEqual({ p: "0", i: "0", c: "0", j: "0" });
  } finally {
    await pool.query(`DROP TRIGGER IF EXISTS ${name} ON audit_events`); await pool.query(`DROP FUNCTION ${name}()`);
  }
  expect(await prepared(f)).toEqual(expect.objectContaining({ state: "prepared", generation: 1, revision: 1 }));
});
it("база запрещает переписать снимок или состояние без истории", async () => {
  const f = await fixture(), first = await prepared(f);
  await expect(pool.query("UPDATE customer_projection_inputs SET payload_envelope='other' WHERE id=$1", [first.inputId])).rejects.toThrow();
  await expect(pool.query("UPDATE customer_projections SET state='canceled',revision=revision+1 WHERE id=$1", [first.id])).rejects.toThrow();
  await expect(pool.query("DELETE FROM customer_projection_inputs WHERE id=$1", [first.inputId])).rejects.toThrow();
});
