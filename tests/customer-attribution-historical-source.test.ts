import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { transaction } from "../src/server/db";
import { encryptToken } from "../src/server/auth/token-crypto";
import { CustomerProjections } from "../src/server/analytics/customer-projections";
import { projectionStatusFixture } from "./helpers/projection-status-fixture";

let pool: Pool; const owners: string[] = [], key = Buffer.alloc(32, 68).toString("base64");
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 6 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

async function fixture() {
  const f = await projectionStatusFixture(pool, owners, key), sent = await f.uploaded();
  const read = () => transaction(pool, db => f.service.historicalAttributionCandidate(db, f.owner, f.business, sent.prepared.id));
  const strict = () => transaction(pool, db => f.service.attributionSource(db, f.owner, f.business, sent.prepared.id));
  const regrant = async (connection = f.connection, token = "fixture-new-grant") => {
    await pool.query("UPDATE metrika_connections SET id=$3,tokens_envelope=$4 WHERE owner_id=$1 AND business_id=$2",
      [f.owner, f.business, connection, encryptToken(JSON.stringify({ accessToken: token }), `${f.owner}:metrika:${f.business}:tokens:${connection}`, key)]);
  };
  return { ...f, ...sent, read, strict, regrant };
}

it("проверяет исходный вход, даёт устойчивый кандидат и не создаёт право повторной отправки", async () => {
  const f = await fixture(), first = await f.read();
  expect(first).toMatchObject({ projectionId: f.prepared.id, inputId: f.prepared.inputId, uploadId: "9007199254740993", counterId: 81,
    leadGoalId: 102, goalId: 103, website: f.origin, timeZone: "Europe/Moscow", paidAt: f.paidAt });
  expect(first?.sourceHash).toMatch(/^[a-f0-9]{64}$/);
  expect(await f.read()).toEqual(first);
  expect((await f.strict())?.inputId).toBe(f.prepared.inputId);
  expect((await pool.query("SELECT count(*) FROM customer_projection_attempts WHERE projection_id=$1", [f.prepared.id])).rows[0].count).toBe("1");
});

it("тот же токен с новым шифротекстом меняет отпечаток кандидата, но не восстанавливает старое право", async () => {
  const f = await fixture(), before = await f.read();
  await f.regrant(f.connection, "fixture-status-token");
  const after = await f.read();
  expect(after?.sourceHash).not.toBe(before?.sourceHash);
  expect(after?.credential.tokenEnvelopeHash).not.toBe(before?.credential.tokenEnvelopeHash);
  expect(after).toMatchObject({ inputId: before!.inputId, uploadId: before!.uploadId, contextHash: before!.contextHash });
  expect(await f.strict()).toBeNull();
});

it("новое подключение того же источника допускает только кандидат для будущего прямого GET", async () => {
  const f = await fixture(), before = await f.read(), connection = randomUUID();
  await f.regrant(connection);
  const after = await f.read();
  expect(after).toMatchObject({ inputId: before!.inputId, uploadId: before!.uploadId, token: "fixture-new-grant", credential: { connectionId: connection } });
  expect(after?.sourceHash).not.toBe(before?.sourceHash);
  expect(await f.strict()).toBeNull();
  expect(await f.service.prepare(f.owner, f.business, { personId: f.personId, testMode: false })).toMatchObject({ inputId: f.prepared.inputId });
  expect((await pool.query("SELECT count(*) FROM customer_projection_attempts WHERE projection_id=$1", [f.prepared.id])).rows[0].count).toBe("1");
});

it.each([
  { change: "UPDATE metrika_connections SET counter_id=82 WHERE business_id=$1" },
  { change: "UPDATE metrika_connections SET time_zone_name='UTC' WHERE business_id=$1" },
  { change: "UPDATE metrika_connections SET token_expires_at=clock_timestamp()-interval '1 second' WHERE business_id=$1" },
  { change: "UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1" },
  { change: "UPDATE businesses SET website='https://other.example' WHERE id=$1" },
])("отказывает изменённому источнику: $change", async ({ change }) => {
  const f = await fixture(); await f.regrant(randomUUID());
  await pool.query(change, [f.business]);
  expect(await f.read()).toBeNull();
});

it("повторное подтверждение истории не маскируется как обновление доступа", async () => {
  const f = await fixture(); await f.regrant(randomUUID());
  const state = (await pool.query<{ revision: number }>("SELECT revision FROM customer_history_states WHERE person_id=$1", [f.personId])).rows[0]!;
  await f.history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId: f.personId,
    testMode: false, classification: "existing", expectedRevision: state.revision, expectedFirstPayment: { leadId: f.paid.id, paidAt: f.paidAt } });
  expect(await f.read()).toBeNull();
});

it("чужой владелец, бизнес и неверный ключ не читают прежнюю оплату", async () => {
  const f = await fixture(), foreign = await fixture();
  await expect(transaction(pool, db => f.service.historicalAttributionCandidate(db, foreign.owner, f.business, f.prepared.id))).rejects.toThrow();
  await expect(transaction(pool, db => f.service.historicalAttributionCandidate(db, foreign.owner, foreign.business, f.prepared.id))).rejects.toThrow();
  await expect(transaction(pool, db => new CustomerProjections(pool, Buffer.alloc(32, 69).toString("base64"))
    .historicalAttributionCandidate(db, f.owner, f.business, f.prepared.id))).rejects.toThrow();
});

it("непринятая отправка и противоречивый результат не дают исторический кандидат", async () => {
  const f = await projectionStatusFixture(pool, owners, key), pending = await f.prepare();
  expect(await transaction(pool, db => f.service.historicalAttributionCandidate(db, f.owner, f.business, pending.prepared.id))).toBeNull();
  const conflict = await fixture();
  await conflict.service.observe(conflict.owner, conflict.business, conflict.attemptId, { kind: "rejected", source: "post" });
  expect(await conflict.read()).toBeNull();
});

it("повторное историческое чтение не переписывает неизменяемые вход, оплату и наблюдения", async () => {
  const f = await fixture();
  const before = (await pool.query("SELECT row_to_json(i) input FROM customer_projection_inputs i WHERE id=$1", [f.prepared.inputId])).rows[0];
  await f.regrant(randomUUID()); await f.read(); await f.read();
  expect((await pool.query("SELECT row_to_json(i) input FROM customer_projection_inputs i WHERE id=$1", [f.prepared.inputId])).rows[0]).toEqual(before);
  expect((await pool.query("SELECT status,revision FROM customer_ledger_leads WHERE id=$1", [f.paid.id])).rows[0]).toEqual({ status: "paid", revision: f.paid.revision });
  expect((await pool.query("SELECT count(*) FROM customer_projection_observations WHERE projection_id=$1", [f.prepared.id])).rows[0].count).toBe("1");
});
