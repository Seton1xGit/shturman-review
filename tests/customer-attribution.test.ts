import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { CustomerAttribution } from "../src/server/analytics/customer-attribution";
import type { Job } from "../src/server/jobs/store";
import { projectionStatusFixture } from "./helpers/projection-status-fixture";

const key = Buffer.alloc(32, 31).toString("base64"), owners: string[] = [];
let pool: Pool;
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 6 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
});
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

async function fixture() {
  const f = await projectionStatusFixture(pool, owners, key), sent = await f.uploaded(), service = new CustomerAttribution(pool, key);
  const prepared = await service.prepare(f.owner, f.business, sent.prepared.id);
  const claim = async () => (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [prepared.jobId, randomUUID()])).rows[0]!;
  const job = await claim();
  const permitted = (await pool.query("SELECT permitted_at FROM customer_projection_attempts WHERE id=$1", [sent.attemptId])).rows[0].permitted_at as Date;
  const response = (status = "PROCESSED") => ({ id: "9007199254740993", create_time: permitted.toISOString(), source_quantity: 1, line_quantity: 1, comment: "", type: "BASIC", client_id_type: "CLIENT_ID", status });
  const comment = (await pool.query("SELECT comment FROM customer_projection_inputs WHERE projection_id=$1", [sent.prepared.id])).rows[0].comment as string;
  return { ...f, ...sent, check: prepared, service, job, claim, response: (status = "PROCESSED") => ({ ...response(status), comment }) };
}

it("конкурентная подготовка одного принятого input сохраняет одну проверку и задачу", async () => {
  const f = await fixture();
  const results = await Promise.all([f.service.prepare(f.owner, f.business, f.prepared.id), f.service.prepare(f.owner, f.business, f.prepared.id)]);
  expect(results.map(row => row.id)).toEqual([f.check.id, f.check.id]);
  expect((await pool.query("SELECT count(*) FROM jobs WHERE owner_id=$1 AND kind='customer_attribution'", [f.owner])).rows[0].count).toBe("1");
});

it("собственная квитанция обработки закрепляет период, повтор чтения не меняет его даты", async () => {
  const f = await fixture(), permit = await f.service.allowRead(f.job);
  expect((await f.service.observe(f.owner, f.business, permit.id, f.response())).accepted).toBe(true);
  const first = await f.service.read(f.owner, f.business, f.check.id);
  expect(first).toMatchObject({ state: "processed", current: true, period: { kind: "candidate" } });
  expect((await f.service.read(f.owner, f.business, f.check.id)).period).toEqual(first.period);
  expect((await pool.query("SELECT count(*) FROM customer_attribution_receipts WHERE check_id=$1", [f.check.id])).rows[0].count).toBe("1");
});

it.each(["PREPARED", "UPLOADED", "EXPORTED", "MATCHED"])("стадия %s не становится готовым периодом", async status => {
  const f = await fixture(), permit = await f.service.allowRead(f.job);
  expect((await f.service.observe(f.owner, f.business, permit.id, f.response(status))).accepted).toBe(true);
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "waiting", period: null });
});

it.each([
  { change: { id: "17" } }, { change: { comment: "foreign" } }, { change: { type: "CALLS" } },
  { change: { client_id_type: "YCLID" } }, { change: { source_quantity: 2 } }, { change: { line_quantity: 0 } },
  { change: { create_time: "2000-01-01T00:00:00Z" } },
])("не принимает другую загрузку $change", async ({ change }) => {
  const f = await fixture(), permit = await f.service.allowRead(f.job);
  expect((await f.service.observe(f.owner, f.business, permit.id, { ...f.response(), ...change })).accepted).toBe(false);
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "waiting", period: null });
});

it("истёкшее право сохраняет поздний факт, новый исполнитель закрепляет его без повторной отправки", async () => {
  const f = await fixture(), permit = await f.service.allowRead(f.job);
  await pool.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [f.job.id]);
  await f.service.observe(f.owner, f.business, permit.id, f.response());
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "waiting", period: null });
  const next = await f.claim(); expect(await f.service.preflight(next)).toMatchObject({ kind: "done" });
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "processed", current: true });
});

it("отзыв подключения оставляет позднюю квитанцию исторической", async () => {
  const f = await fixture(), permit = await f.service.allowRead(f.job);
  await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1", [f.business]);
  await f.service.observe(f.owner, f.business, permit.id, f.response());
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "stale", current: false, period: null });
  expect((await pool.query("SELECT count(*) FROM customer_attribution_receipts WHERE check_id=$1", [f.check.id])).rows[0].count).toBe("1");
});

it("чужой владелец не читает проверку и не прикрепляет к ней результат", async () => {
  const f = await fixture(), other = await projectionStatusFixture(pool, owners, key), permit = await f.service.allowRead(f.job);
  await expect(f.service.read(other.owner, f.business, f.check.id)).rejects.toThrow();
  await expect(f.service.observe(other.owner, f.business, permit.id, f.response())).rejects.toThrow();
});

it("сама база запрещает подмену загрузки, готовый результат без квитанции и изменение факта", async () => {
  const f = await fixture();
  await expect(pool.query("UPDATE customer_attribution_checks SET upload_id='2' WHERE id=$1", [f.check.id])).rejects.toMatchObject({ code: "23514" });
  await expect(pool.query("UPDATE customer_attribution_checks SET state='processed' WHERE id=$1", [f.check.id])).rejects.toMatchObject({ code: "23514" });
  const permit = await f.service.allowRead(f.job); await f.service.observe(f.owner, f.business, permit.id, f.response());
  await expect(pool.query("UPDATE customer_attribution_receipts SET response='{}' WHERE check_id=$1", [f.check.id])).rejects.toMatchObject({ code: "23514" });
});

it("нельзя стереть всю проверку и квитанции у существующего бизнеса", async () => {
  const f = await fixture(), permit = await f.service.allowRead(f.job);
  await f.service.observe(f.owner, f.business, permit.id, f.response());
  await expect(pool.query("DELETE FROM customer_attribution_checks WHERE id=$1", [f.check.id])).rejects.toMatchObject({ code: "23514" });
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "processed" });
});

it("две несовместимые стадии сохраняются и не оставляют актуального подтверждения", async () => {
  const f = await fixture(), permit = await f.service.allowRead(f.job);
  await f.service.observe(f.owner, f.business, permit.id, f.response());
  await f.service.observe(f.owner, f.business, permit.id, f.response("LINKAGE_FAILURE"));
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "conflict", period: null });
});
