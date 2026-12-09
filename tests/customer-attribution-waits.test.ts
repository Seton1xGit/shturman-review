import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { transaction } from "../src/server/db";
import { CustomerAttribution } from "../src/server/analytics/customer-attribution";
import { CustomerAttributionWorker } from "../src/server/analytics/customer-attribution-worker";
import type { Job } from "../src/server/jobs/store";
import { projectionStatusFixture } from "./helpers/projection-status-fixture";

const key = Buffer.alloc(32, 33).toString("base64"), owners: string[] = [], config = { clientId: "fixture", clientSecret: "fixture", encryptionKey: key };
let pool: Pool;
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 6 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
});
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

async function fixture(aged = false) {
  const f = await projectionStatusFixture(pool, owners, key), sent = await f.uploaded(), service = new CustomerAttribution(pool, key);
  if (aged) await transaction(pool, async db => {
    const source = await f.service.attributionSource(db, f.owner, f.business, sent.prepared.id);
    if (!source) throw Error("Expected accepted source");
    const id = randomUUID(), job = randomUUID();
    await db.query("INSERT INTO customer_attribution_checks(id,owner_id,business_id,projection_id,input_id,attempt_id,upload_id,context_hash,identifier_type,job_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp()-interval '25 hours')", [id, f.owner, f.business, source.projectionId, source.inputId, source.attemptId, source.uploadId, source.contextHash, source.identifierType, job]);
    await db.query("INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload) VALUES($1,$2,'customer_attribution',$3,$4)", [job, f.owner, `customer-attribution:${source.inputId}`, JSON.stringify({ businessId: f.business, checkId: id })]);
  });
  const check = await service.prepare(f.owner, f.business, sent.prepared.id);
  const claim = async () => {
    const job = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 AND state='pending' RETURNING id,owner_id,kind,payload,lease_token,attempts", [check.jobId, randomUUID()])).rows[0];
    expect(job).toBeDefined(); return job!;
  };
  const failNetwork = async () => {
    await pool.query("UPDATE jobs SET state='failed',attempts=max_attempts,lease_token=NULL,lease_until=NULL,finished_at=clock_timestamp() WHERE id=$1", [check.jobId]);
    await service.recoverFailures(4);
    return service.read(f.owner, f.business, check.id);
  };
  return { ...f, ...sent, check, claim, service, failNetwork };
}

it("после 24 часов прекращает ожидание без единого запроса площадке", async () => {
  const f = await fixture(true), noNetwork = vi.fn<typeof fetch>(async () => { throw Error("Expired checks must not reach network"); });
  expect(await new CustomerAttributionWorker(pool, config, noNetwork).run(await f.claim())).toBe(false);
  expect(noNetwork).not.toHaveBeenCalled();
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "attention", attention: { reason: "processing_timeout" }, canRetry: true, period: null });
  expect((await pool.query("SELECT state FROM jobs WHERE id=$1", [f.check.jobId])).rows[0].state).toBe("failed");
});

it("свежая проверка имеет точный срок и остаётся доступной", async () => {
  const f = await fixture(), status = await f.service.read(f.owner, f.business, f.check.id);
  expect(status.attention).toBeNull(); expect(status.canRetry).toBe(false);
  expect(Date.parse(status.deadlineAt) - Date.now()).toBeGreaterThan(23 * 3600000);
  expect(Date.parse(status.deadlineAt) - Date.now()).toBeLessThan(24 * 3600000 + 5000);
  expect(await f.service.preflight(await f.claim())).toMatchObject({ kind: "ready" });
});

it("исчерпанные сетевые ошибки восстанавливаются как отдельная причина только один раз", async () => {
  const f = await fixture(); expect(await f.failNetwork()).toMatchObject({ state: "attention", attention: { reason: "network_failure" } });
  await f.service.recoverFailures(4);
  expect((await pool.query("SELECT count(*) FROM customer_attribution_attention WHERE check_id=$1", [f.check.id])).rows[0].count).toBe("1");
});

it("явный повтор продлевает срок той же проверки и не создаёт новую оплату или задачу", async () => {
  const f = await fixture(true), stopped = await f.failNetwork();
  const result = await f.service.retry(f.owner, f.business, f.check.id, { operationId: randomUUID(), attentionId: stopped.attention!.id });
  expect(result).toMatchObject({ id: f.check.id, jobId: f.check.jobId, state: "waiting", canRetry: false });
  expect(Date.parse(result.deadlineAt) - Date.now()).toBeGreaterThan(23 * 3600000);
  expect(await f.service.preflight(await f.claim())).toMatchObject({ kind: "ready" });
  expect((await pool.query("SELECT count(*) FROM customer_projection_attempts WHERE projection_id=$1", [f.prepared.id])).rows[0].count).toBe("1");
});

it("повтор одной команды не открывает второе окно", async () => {
  const f = await fixture(), stopped = await f.failNetwork(), command = { operationId: randomUUID(), attentionId: stopped.attention!.id };
  await Promise.all([f.service.retry(f.owner, f.business, f.check.id, command), f.service.retry(f.owner, f.business, f.check.id, command)]);
  expect((await pool.query("SELECT count(*) FROM customer_attribution_retry_windows WHERE check_id=$1", [f.check.id])).rows[0].count).toBe("1");
});

it("две разные команды для одной остановки не сбрасывают задачу дважды", async () => {
  const f = await fixture(), stopped = await f.failNetwork();
  const results = await Promise.allSettled([1, 2].map(() => f.service.retry(f.owner, f.business, f.check.id, { operationId: randomUUID(), attentionId: stopped.attention!.id })));
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
});

it("старая остановка и старый успешный повтор не отменяют новую остановку", async () => {
  const f = await fixture(), first = await f.failNetwork(), command = { operationId: randomUUID(), attentionId: first.attention!.id };
  await f.service.retry(f.owner, f.business, f.check.id, command); const second = await f.failNetwork();
  expect(second.attention!.id).not.toBe(first.attention!.id);
  await expect(f.service.retry(f.owner, f.business, f.check.id, { operationId: randomUUID(), attentionId: first.attention!.id })).rejects.toThrow();
  expect(await f.service.retry(f.owner, f.business, f.check.id, command)).toMatchObject({ state: "attention", attention: { id: second.attention!.id } });
  expect((await pool.query("SELECT state FROM jobs WHERE id=$1", [f.check.jobId])).rows[0].state).toBe("failed");
});

it("чужой владелец и отозванный источник не разрешают повтор", async () => {
  const f = await fixture(), stopped = await f.failNetwork(), other = await projectionStatusFixture(pool, owners, key);
  const command = { operationId: randomUUID(), attentionId: stopped.attention!.id };
  await expect(f.service.retry(other.owner, f.business, f.check.id, command)).rejects.toThrow();
  await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1", [f.business]);
  await expect(f.service.retry(f.owner, f.business, f.check.id, command)).rejects.toThrow();
  expect((await pool.query("SELECT count(*) FROM customer_attribution_retry_windows WHERE check_id=$1", [f.check.id])).rows[0].count).toBe("0");
});

it("SQL не обходит остановку без собственного нового окна", async () => {
  const f = await fixture(); await f.failNetwork();
  await pool.query("UPDATE jobs SET state='pending',attempts=0 WHERE id=$1", [f.check.jobId]);
  await expect(pool.query("UPDATE customer_attribution_checks SET state='waiting' WHERE id=$1", [f.check.id])).rejects.toMatchObject({ code: "23514" });
});

it("истёкший срок нельзя обойти прямым допуском чтения", async () => {
  const f = await fixture(true), job = await f.claim();
  await expect(f.service.allowRead(job)).rejects.toThrow();
  await expect(pool.query("INSERT INTO customer_attribution_reads(id,check_id,owner_id,business_id,job_id,lease_token) VALUES($1,$2,$3,$4,$5,$6)", [randomUUID(), f.check.id, f.owner, f.business, job.id, job.lease_token])).rejects.toMatchObject({ code: "23514" });
});

it("без конфигурации исчерпание попыток тоже получает сохранённую причину", async () => {
  const f = await fixture(), noNetwork = vi.fn<typeof fetch>(async () => { throw Error("No configuration must not reach network"); });
  for (let turn = 0; turn < 5; turn++) expect(await new CustomerAttributionWorker(pool, null, noNetwork).run(await f.claim())).toBe(false);
  expect(noNetwork).not.toHaveBeenCalled();
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "attention", attention: { reason: "network_failure" } });
});

it("поздняя квитанция после остановки сохраняется, но ждёт явного повтора", async () => {
  const f = await fixture(), permit = await f.service.allowRead(await f.claim()), stopped = await f.failNetwork();
  const saved = (await pool.query("SELECT i.comment,a.permitted_at FROM customer_projection_inputs i JOIN customer_projection_attempts a ON a.input_id=i.id WHERE a.id=$1", [f.attemptId])).rows[0];
  await f.service.observe(f.owner, f.business, permit.id, { id: "9007199254740993", create_time: (saved.permitted_at as Date).toISOString(), source_quantity: 1, line_quantity: 1, comment: saved.comment, type: "BASIC", client_id_type: "CLIENT_ID", status: "PROCESSED" });
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "attention", period: null });
  expect((await pool.query("SELECT state FROM jobs WHERE id=$1", [f.check.jobId])).rows[0].state).toBe("failed");
  await f.service.retry(f.owner, f.business, f.check.id, { operationId: randomUUID(), attentionId: stopped.attention!.id });
  expect(await f.service.preflight(await f.claim())).toMatchObject({ kind: "done" });
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "processed" });
});
