import { createHash, randomUUID } from "node:crypto";
import { AnalyticsOperations } from "../src/server/analytics/operations";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { CustomerProjectionSchedule } from "../src/server/analytics/customer-projection-schedule";
import { projectionStatusFixture } from "./helpers/projection-status-fixture";

let pool: Pool; const owners: string[] = [], key = Buffer.alloc(32, 42).toString("base64");
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 4 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });
const fixture = (options?: Parameters<typeof projectionStatusFixture>[3]) => projectionStatusFixture(pool, owners, key, options);
type Fixture = Awaited<ReturnType<typeof fixture>>;
const read = (f: Fixture) => f.service.readStatus(f.owner, f.business, { personId: f.personId, testMode: f.testMode });
async function counts(f: Fixture) {
  const tables = ["jobs", "analytics_operations", "customer_projections", "customer_projection_inputs", "customer_projection_attempts", "customer_projection_observations", "customer_projection_changes", "audit_events"];
  return Promise.all(tables.map(async table => (await pool.query(`SELECT count(*) FROM ${table} WHERE owner_id=$1`, [f.owner])).rows[0].count));
}

it.each(["rejected", "conflict", "unknown"] as const)("состояние цели %s не скрывается за ожиданием передачи", async state => {
  const f = await fixture({ goal: false }), operations = new AnalyticsOperations(pool, { clientId: "fixture", clientSecret: "fixture", encryptionKey: key }), id = randomUUID();
  await operations.prepare(f.owner, f.business, { id, sourceId: f.connection, kind: "paid_goal" });
  const envelope = (await pool.query<{ tokens_envelope: string }>("SELECT tokens_envelope FROM metrika_connections WHERE business_id=$1", [f.business])).rows[0]!.tokens_envelope;
  const claim = await operations.claim(f.owner, f.business, id, createHash("sha256").update(envelope).digest("hex"));
  await operations.finish(f.owner, f.business, id, claim.claimToken, { state });
  const before = await counts(f);
  expect(await read(f)).toMatchObject(state === "unknown" ? { state: "preparing", reason: "goal_not_ready", needsAttention: false } : { state: "inactive", reason: "goal_" + state, needsAttention: true });
  expect(await counts(f)).toEqual(before);
});
it("доказанный отказ загрузки требует внимания и не создаёт повторную попытку чтением", async () => {
  const f = await fixture(), { job } = await f.prepare(), permission = await f.service.authorize(job); if (permission.kind !== "send") throw Error("Expected send");
  await f.service.observe(f.owner, f.business, permission.attemptId, { kind: "rejected", source: "post" }); const before = await counts(f);
  expect(await read(f)).toMatchObject({ state: "rejected", uploadedBefore: false, needsAttention: true }); expect(await counts(f)).toEqual(before);
});
it("чтение пригодной оплаты ничего не создаёт и не раскрывает технический снимок", async () => {
  const f = await fixture(), before = await counts(f), result = await read(f);
  expect(result).toEqual({ businessId: f.business, personId: f.personId, testMode: false, state: "waiting", reason: null, uploadedBefore: false, updatedAt: null, needsAttention: false, attribution: "unknown" });
  expect(await counts(f)).toEqual(before); expect(JSON.stringify(result)).not.toMatch(/envelope|9007199254740993|token|context_hash|jobId/);
});
it.each([{ classification: "unknown" as const, reason: "unconfirmed" }, { classification: "existing" as const, reason: "existing" }, { testMode: true, reason: "test" }, { identifier: false, reason: "identifier_missing" }])("объясняет отсутствие передачи: $reason", async ({ reason, ...options }) => {
  const f = await fixture(options); expect(await read(f)).toMatchObject({ state: "inactive", reason, uploadedBefore: false, attribution: "unknown" });
});
it("защищает владельца, бизнес, режим и строгую форму запроса", async () => {
  const f = await fixture(), other = await fixture();
  await expect(f.service.readStatus(other.owner, f.business, { personId: f.personId, testMode: false })).rejects.toMatchObject({ status: 404 });
  await expect(f.service.readStatus(f.owner, f.business, { personId: other.personId, testMode: false })).rejects.toMatchObject({ status: 404 });
  await expect(f.service.readStatus(f.owner, f.business, { personId: f.personId, testMode: true })).rejects.toMatchObject({ status: 404 });
  await expect(f.service.readStatus(f.owner, f.business, { personId: f.personId, testMode: false, owner: other.owner })).rejects.toThrow();
});
it("показывает подготовку цели и ожидающую задачу без записи", async () => {
  const f = await fixture({ goal: false }); expect(await read(f)).toMatchObject({ state: "preparing", reason: "goal_not_ready" });
  await new CustomerProjectionSchedule(pool, { clientId: "fixture", clientSecret: "fixture", encryptionKey: key }).schedule();
  const before = await counts(f); expect(await read(f)).toMatchObject({ state: "preparing", reason: "goal_not_ready" }); expect(await counts(f)).toEqual(before);
});
it("после подготовки передачи показывает очередь, не выдавая отправку за успех", async () => {
  const f = await fixture(); await f.prepare(); const before = await counts(f);
  expect(await read(f)).toMatchObject({ state: "queued", uploadedBefore: false, needsAttention: false }); expect(await counts(f)).toEqual(before);
});
it("неизвестный ответ остаётся неизвестным и чтение не выдаёт нового допуска", async () => {
  const f = await fixture(), { job } = await f.prepare(), permission = await f.service.authorize(job); if (permission.kind !== "send") throw Error("Expected send");
  expect(await read(f)).toMatchObject({ state: "sending", uploadedBefore: false });
  await f.service.observe(f.owner, f.business, permission.attemptId, { kind: "unknown", source: "post" }); const before = await counts(f);
  expect(await read(f)).toMatchObject({ state: "unknown", uploadedBefore: false }); expect(await counts(f)).toEqual(before);
});
it("принятая загрузка не доказывает клиента из рекламы", async () => {
  const f = await fixture(); await f.uploaded(); const before = await counts(f), result = await read(f);
  expect(result).toMatchObject({ state: "uploaded", uploadedBefore: true, attribution: "unknown", needsAttention: false }); expect(result.updatedAt).not.toBeNull(); expect(await counts(f)).toEqual(before);
});
it("снятая оплата не стирает факт ранее принятой загрузки и чтение не меняет корень", async () => {
  const f = await fixture(), { prepared } = await f.uploaded();
  await f.ledger.change(f.owner, f.business, { action: "set_status", operationId: randomUUID(), leadId: f.paid.id, expectedRevision: f.paid.revision, status: "lost" });
  const before = await counts(f); expect(await read(f)).toMatchObject({ state: "inactive", reason: "missing_payment", uploadedBefore: true, needsAttention: true });
  expect(await counts(f)).toEqual(before); expect((await pool.query("SELECT state FROM customer_projections WHERE id=$1", [prepared.id])).rows[0].state).toBe("uploaded");
});
it("изменённое подключение не оставляет актуальный успех, но сохраняет исторический", async () => {
  const f = await fixture(); await f.uploaded(); await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1", [f.business]);
  expect(await read(f)).toMatchObject({ state: "inactive", reason: "source_changed", uploadedBefore: true, needsAttention: true });
});
it("изменение первой оплаты требует повторного уточнения истории", async () => {
  const f = await fixture(); await f.prepare();
  await f.ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: f.paid.id, expectedRevision: f.paid.revision, paidAt: new Date(Date.parse(f.paidAt) - 1000).toISOString(), customer: { id: f.personId } });
  expect(await read(f)).toMatchObject({ state: "inactive", reason: "history_changed", needsAttention: true });
});
