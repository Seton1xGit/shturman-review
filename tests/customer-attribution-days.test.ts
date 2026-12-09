import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { transaction } from "../src/server/db";
import { CustomerAttribution } from "../src/server/analytics/customer-attribution";
import { CustomerAttributionDays } from "../src/server/analytics/customer-attribution-days";
import { customerAttributionDayBatch } from "../src/server/analytics/customer-attribution-plan";
import { MetrikaLogSnapshotWorker } from "../src/server/analytics/metrika-log-snapshot-worker";
import { metrikaLogPlan } from "../src/server/integrations/metrika-logs";
import { MetrikaLogSnapshots } from "../src/server/analytics/metrika-log-snapshots";
import type { Job } from "../src/server/jobs/store";
import { projectionStatusFixture } from "./helpers/projection-status-fixture";

let pool: Pool;
const owners: string[] = [], key = Buffer.alloc(32, 63).toString("base64");
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 6 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

async function fixture(processed = true) {
  const f = await projectionStatusFixture(pool, owners, key), sent = await f.uploaded(), checks = new CustomerAttribution(pool, key);
  const check = await checks.prepare(f.owner, f.business, sent.prepared.id);
  if (processed) {
    const job = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [check.jobId, randomUUID()])).rows[0]!;
    const permit = await checks.allowRead(job);
    const saved = (await pool.query("SELECT i.comment,a.permitted_at FROM customer_projection_inputs i JOIN customer_projection_attempts a ON a.input_id=i.id WHERE a.id=$1", [sent.attemptId])).rows[0];
    await checks.observe(f.owner, f.business, permit.id, { id: "9007199254740993", create_time: (saved.permitted_at as Date).toISOString(), source_quantity: 1, line_quantity: 1, comment: saved.comment, type: "BASIC", client_id_type: "CLIENT_ID", status: "PROCESSED" });
  }
  return { ...f, check, checks, queue: new CustomerAttributionDays(pool, key), logs: new MetrikaLogSnapshots(pool, key) };
}

async function completeEmpty(f: Awaited<ReturnType<typeof fixture>>, day: string, source: "hits" | "visits") {
  const prepared = await f.logs.prepare(f.owner, f.business, { id: randomUUID(), day, source });
  const job = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [prepared.jobId, randomUUID()])).rows[0]!;
  const fields = metrikaLogPlan({ day, source, timeZone: "Europe/Moscow" }, new Date()).fields;
  const requestId = (BigInt("0x" + randomUUID().replaceAll("-", "")) % 1000000000000000000n + 1n).toString();
  const record = (status: string) => ({ log_request: { request_id: requestId, counter_id: 81, source, date1: day, date2: day, fields, attribution: "AUTOMATIC", status, size: 0, parts: [] } });
  let cleaned = false;
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === "/management/v1/counter/81") return Response.json({ counter: { id: 81, code: "fixture-counter-code", name: "Fixture", site: f.origin, status: "Active", permission: "own", time_zone_name: "Europe/Moscow" } });
    if (url.pathname.endsWith("/evaluate")) return Response.json({ log_request_evaluation: { possible: true, max_possible_day_quantity: 21 } });
    if (url.pathname.endsWith("/logrequests")) return Response.json(record("created"));
    if (url.pathname.endsWith("/clean")) { cleaned = true; return Response.json(record("cleaned_by_user")); }
    if (url.pathname.endsWith("/logrequest/" + requestId)) return Response.json(record(cleaned ? "cleaned_by_user" : "processed"));
    throw Error("Unexpected fixture request");
  };
  expect(await new MetrikaLogSnapshotWorker(pool, { clientId: "fixture", clientSecret: "fixture", encryptionKey: key }, fetcher).run(job)).toBe(true);
  return prepared;
}

it("за проход связывает не больше семи уже полностью полученных дней", async () => {
  const f = await fixture(), period = (await f.checks.read(f.owner, f.business, f.check.id)).period!;
  const input = { paidAt: period.paidAt, permittedAt: period.permittedAt, providerCreatedAt: period.providerCreatedAt, processedObservedAt: period.processedObservedAt, timeZone: period.timeZone };
  const batch = customerAttributionDayBatch(input, new Date());
  expect(batch.items).toHaveLength(7);
  for (const item of batch.items) await completeEmpty(f, item.day, item.source);
  const plan = await f.queue.advance(f.owner, f.business, f.check.id);
  expect(plan).toMatchObject({ mapped: 7, complete: 7, enumerationDone: false, state: "collecting", cursor: batch.cursor });
  expect((await f.queue.advance(f.owner, f.business, f.check.id))!.mapped).toBe(9);
});

it("разные бизнесы с одним счётчиком делят лимит двух, но не чужие данные", async () => {
  const a = await fixture(), b = await fixture();
  await Promise.all([a.queue.advance(a.owner, a.business, a.check.id), b.queue.advance(b.owner, b.business, b.check.id)]);
  expect((await pool.query("SELECT count(*) FROM metrika_log_exports WHERE business_id=ANY($1::uuid[])", [[a.business, b.business]])).rows[0].count).toBe("2");
  const mapped = (await pool.query("SELECT count(*) FROM customer_attribution_days WHERE business_id=ANY($1::uuid[])", [[a.business, b.business]])).rows[0].count;
  expect(mapped).toBe("2");
});

it("не начинает выгрузку до собственной квитанции обработки", async () => {
  const f = await fixture(false);
  expect(await f.queue.advance(f.owner, f.business, f.check.id)).toBeNull();
  expect((await pool.query("SELECT count(*) FROM metrika_log_exports WHERE business_id=$1", [f.business])).rows[0].count).toBe("0");
});
it("два планировщика сохраняют одну очередь и не больше двух активных выгрузок на счётчик", async () => {
  const f = await fixture();
  const result = await Promise.all([f.queue.advance(f.owner, f.business, f.check.id), f.queue.advance(f.owner, f.business, f.check.id)]);
  expect(result[0]!.id).toBe(result[1]!.id);
  expect(result[1]).toMatchObject({ state: "collecting", mapped: 2, complete: 0, enumerationDone: false });
  expect((await pool.query("SELECT count(*) FROM metrika_log_exports WHERE counter_id=81 AND business_id=$1", [f.business])).rows[0].count).toBe("2");
});
it("повтор не двигает курсор через день, для которого ещё нет места", async () => {
  const f = await fixture(), first = await f.queue.advance(f.owner, f.business, f.check.id);
  const again = await f.queue.advance(f.owner, f.business, f.check.id);
  expect(again).toEqual(first);
  expect((await pool.query("SELECT count(*) FROM customer_attribution_days WHERE plan_id=$1", [first!.id])).rows[0].count).toBe("2");
});
it("общая транзакция отменяет подготовленную выгрузку и задачу вместе", async () => {
  const f = await fixture(), id = randomUUID();
  const period = (await f.checks.read(f.owner, f.business, f.check.id)).period!;
  await expect(transaction(pool, async db => {
    await f.logs.prepareWithin(db, f.owner, f.business, { id, day: period.hits!.from, source: "hits" });
    throw Error("fixture rollback");
  })).rejects.toThrow("fixture rollback");
  expect((await pool.query("SELECT count(*) FROM metrika_log_exports WHERE id=$1", [id])).rows[0].count).toBe("0");
  expect((await pool.query("SELECT count(*) FROM jobs WHERE dedupe_key=$1", [`metrika-log-export:${id}`])).rows[0].count).toBe("0");
});
it("переиспользует собственный свежий день вместо второй задачи", async () => {
  const f = await fixture(), period = (await f.checks.read(f.owner, f.business, f.check.id)).period!;
  const existing = await f.logs.prepare(f.owner, f.business, { id: randomUUID(), day: period.hits!.from, source: "hits" });
  const plan = await f.queue.advance(f.owner, f.business, f.check.id);
  expect((await pool.query("SELECT export_id FROM customer_attribution_days WHERE plan_id=$1 AND source='hits' AND day=$2", [plan!.id, period.hits!.from])).rows[0].export_id).toBe(existing.id);
  expect(plan!.mapped).toBe(2);
});
it("смена подключения убирает актуальность, но не удаляет историю дней", async () => {
  const f = await fixture(), plan = await f.queue.advance(f.owner, f.business, f.check.id);
  await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1", [f.business]);
  expect(await f.queue.read(f.owner, f.business, plan!.id)).toMatchObject({ state: "stale", complete: 0, current: false, mapped: 2 });
  expect(await f.queue.advance(f.owner, f.business, f.check.id)).toBeNull();
});
it("чужой владелец не читает очередь и не создаёт дни", async () => {
  const f = await fixture(), plan = await f.queue.advance(f.owner, f.business, f.check.id);
  await expect(f.queue.read(randomUUID(), f.business, plan!.id)).rejects.toMatchObject({ status: 404 });
  await expect(f.queue.advance(randomUUID(), f.business, f.check.id)).rejects.toMatchObject({ status: 404 });
});
it("база запрещает пропуск дней курсором и подмену периода", async () => {
  const f = await fixture(), plan = await f.queue.advance(f.owner, f.business, f.check.id);
  await expect(pool.query("UPDATE customer_attribution_day_plans SET hits_next=NULL,visits_next=NULL WHERE id=$1", [plan!.id])).rejects.toMatchObject({ code: "23514" });
  await expect(pool.query("UPDATE customer_attribution_day_plans SET hits_to=hits_from WHERE id=$1", [plan!.id])).rejects.toMatchObject({ code: "23514" });
  expect(await f.queue.read(f.owner, f.business, plan!.id)).toMatchObject({ enumerationDone: false, mapped: 2 });
});
it("историю нельзя удалить отдельно от бизнеса", async () => {
  const f = await fixture(), plan = await f.queue.advance(f.owner, f.business, f.check.id);
  await expect(pool.query("DELETE FROM customer_attribution_days WHERE plan_id=$1", [plan!.id])).rejects.toMatchObject({ code: "23514" });
  await expect(pool.query("DELETE FROM customer_attribution_day_plans WHERE id=$1", [plan!.id])).rejects.toMatchObject({ code: "23514" });
});
it("расписание само находит обработанные оплаты и не теряет очередь при повторе", async () => {
  const f = await fixture();
  expect(await f.queue.schedule(4)).toBeGreaterThan(0);
  expect((await pool.query("SELECT count(*) FROM customer_attribution_day_plans WHERE check_id=$1", [f.check.id])).rows[0].count).toBe("1");
  expect(await f.queue.schedule(4)).toBe(0);
  expect((await pool.query("SELECT count(*) FROM metrika_log_exports WHERE business_id=$1", [f.business])).rows[0].count).toBe("2");
});
