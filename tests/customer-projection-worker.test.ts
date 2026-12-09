import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { encryptToken } from "../src/server/auth/token-crypto";
import { CustomerLedger } from "../src/server/analytics/customer-ledger";
import { CustomerHistory } from "../src/server/analytics/customer-history";
import { CustomerProjections } from "../src/server/analytics/customer-projections";
import { CustomerProjectionWorker } from "../src/server/analytics/customer-projection-worker";
import { runWorker } from "../src/server/jobs/worker-loop";
import { claimJob, failJob, type Job } from "../src/server/jobs/store";
import { leadCollectionFixture } from "./helpers/lead-collection-fixture";

let pool: Pool; const owners: string[] = [], key = Buffer.alloc(32, 40).toString("base64");
const config = { clientId: "fixture", clientSecret: "fixture", redirectUri: "https://example.test/callback", encryptionKey: key };
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: url, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 60000);
afterAll(async () => { if (pool) { for (const owner of owners) await pool.query('DELETE FROM "user" WHERE id=$1', [owner]); await pool.end(); } });

async function fixture() {
  const f = await leadCollectionFixture(pool, owners), ledger = new CustomerLedger(pool, key), history = new CustomerHistory(pool, key), service = new CustomerProjections(pool, key);
  await pool.query("UPDATE metrika_connections SET tokens_envelope=$2 WHERE business_id=$1", [f.business, encryptToken(JSON.stringify({ accessToken: "fixture-projection-worker-token" }), `${f.owner}:metrika:${f.business}:tokens:${f.connection}`, key)]);
  const lead = await ledger.receive(f.owner, f.business, { operationId: randomUUID(), externalId: randomUUID(), testMode: false, occurredAt: "2026-11-29T10:00:00.000Z", clientId: "9007199254740993" });
  const paidAt = new Date(Date.now() - 3600000).toISOString();
  const paid = await ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt, customer: { reference: "customer" } });
  await history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId: paid.customerId!, testMode: false, classification: "new", expectedRevision: 0, expectedFirstPayment: { leadId: paid.id, paidAt } });
  const eventName = `shturman_first_paid_${f.business.replaceAll("-", "")}`;
  await pool.query("INSERT INTO analytics_operations(id,business_id,owner_id,kind,source_id,website,target_counter_id,request_input,request_payload,request_hash,state,claim_token,source_token_hash,may_have_applied,provider_id,reason) VALUES($1,$2,$3,'paid_goal',$4,$5,81,$6,'{}',$7,'verified',$8,$7,true,103,'verified')", [randomUUID(), f.business, f.owner, f.connection, f.origin, JSON.stringify({ eventName }), "0".repeat(64), randomUUID()]);
  const prepared = await service.prepare(f.owner, f.business, { personId: paid.customerId!, testMode: false }); if (prepared.state === "not_eligible") throw Error("Expected preparation");
  const job = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [prepared.jobId, randomUUID()])).rows[0]!;
  const comment = (await pool.query<{ comment: string }>("SELECT comment FROM customer_projection_inputs WHERE id=$1", [prepared.inputId])).rows[0]!.comment;
  return { ...f, service, history, paid, prepared, job, eventName, comment, paidAt };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function row(f: Fixture, patch: Record<string, unknown> = {}) {
  return { id: "9007199254740993", create_time: new Date().toISOString(), source_quantity: 1, line_quantity: 1, type: "BASIC", comment: f.comment, client_id_type: "CLIENT_ID", status: "PROCESSED", ...patch };
}
function provider(f: Fixture, action?: (url: URL, init?: RequestInit) => Promise<Response>) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api-metrika.yandex.net");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    if (url.pathname === "/management/v1/counter/81") return json({ counter: { id: 81, name: "Fixture", code: "fixture-counter-code", site: new URL(f.origin).hostname, status: "Active", permission: "own", time_zone_name: "Europe/Moscow" } });
    if (url.pathname.endsWith("/goals")) return json({ goals: [{ id: 103, name: "Первый оплаченный новый клиент — Штурман", type: "action", conditions: [{ type: "exact", url: f.eventName }] }] });
    if (action) return action(url, init);
    if (url.pathname.endsWith("/upload")) {
      expect(init?.method).toBe("POST"); expect(url.searchParams.get("comment")).toBe(f.comment);
      const file = (init?.body as FormData).get("file") as Blob;
      expect(await file.text()).toBe(`ClientId,Target,DateTime\r\n9007199254740993,${f.eventName},${Math.floor(Date.parse(f.paidAt) / 1000)}\r\n`);
      return json({ uploading: row(f) });
    }
    throw Error("Unexpected request");
  });
}
async function state(f: Fixture) {
  return (await pool.query("SELECT p.state,j.state job_state,(SELECT count(*)::int FROM customer_projection_attempts WHERE projection_id=p.id) attempts FROM customer_projections p JOIN jobs j ON j.id=$2 WHERE p.id=$1", [f.prepared.id, f.job.id])).rows[0];
}
async function reclaim(f: Fixture) {
  return (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [f.job.id, randomUUID()])).rows[0]!;
}

it.each(["prepared", "unknown", "uploaded"] as const)("возобновление исчерпанной задачи %s сохраняет снимок и прежнее разрешение", async mode => {
  const f = await fixture();
  if (mode !== "prepared") {
    const permission = await f.service.authorize(f.job);
    if (permission.kind !== "send") throw Error("Expected initial sending permission");
    if (mode === "uploaded") await f.service.observe(f.owner, f.business, permission.attemptId, { kind: "uploaded", uploadId: "9007199254740993", source: "post" });
  }
  const frozen = (await pool.query("SELECT to_jsonb(i) snapshot FROM customer_projection_inputs i WHERE id=$1", [f.prepared.inputId])).rows[0].snapshot;
  await pool.query("UPDATE jobs SET attempts=max_attempts WHERE id=$1", [f.job.id]);
  expect(await failJob(pool, f.job)).toBe(true);
  expect((await state(f)).job_state).toBe("failed");
  expect((await pool.query("UPDATE jobs SET state='pending',attempts=0,run_after=clock_timestamp(),finished_at=NULL WHERE id=$1 AND state='failed' RETURNING id", [f.job.id])).rowCount).toBe(1);
  const resumed = await claimJob(pool); expect(resumed?.id).toBe(f.job.id);
  if (!resumed) throw Error("Expected recovered job");
  expect(resumed.lease_token).not.toBe(f.job.lease_token);
  const network = mode === "unknown" ? provider(f, async url => {
    expect(url.pathname.endsWith("/uploadings")).toBe(true);
    return json({ uploadings: [row(f)] });
  }) : provider(f);
  expect(await new CustomerProjectionWorker(pool, config, network).run(resumed)).toBe(true);
  expect(await state(f)).toMatchObject({ state: "uploaded", attempts: 1, job_state: "succeeded" });
  expect((await pool.query("SELECT to_jsonb(i) snapshot FROM customer_projection_inputs i WHERE id=$1", [f.prepared.inputId])).rows[0].snapshot).toEqual(frozen);
  expect(network.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(mode === "prepared" ? 1 : 0);
  if (mode === "uploaded") expect(network).not.toHaveBeenCalled();
});

it("неактуальная история до начала проверки завершает отмену без сетевых запросов", async () => {
  const f = await fixture(), network = provider(f);
  await f.history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId: f.paid.customerId!, testMode: false, classification: "existing", expectedRevision: 1, expectedFirstPayment: { leadId: f.paid.id, paidAt: f.paidAt } });
  expect(await new CustomerProjectionWorker(pool, config, network).run(f.job)).toBe(true);
  expect(await state(f)).toMatchObject({ state: "canceled", job_state: "succeeded", attempts: 0 });
  expect(network).not.toHaveBeenCalled();
});

it("остановка во время POST сохраняет неизвестный исход и не создаёт вторую попытку", async () => {
  const f = await fixture(), controller = new AbortController();
  const network = provider(f, async (_url, init) => {
    controller.abort();
    init?.signal?.throwIfAborted();
    throw Error("Expected aborted request");
  });
  expect(await new CustomerProjectionWorker(pool, config, network, { signal: controller.signal }).run(f.job)).toBe(false);
  expect(await state(f)).toMatchObject({ state: "unknown", attempts: 1, job_state: "pending" });
  expect(network.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});

it("общая очередь передаёт оплату с конфигурацией Метрики без конфигурации Директа", async () => {
  const f = await fixture(), network = provider(f), controller = new AbortController(), messages: string[] = [];
  await pool.query("UPDATE jobs SET state='pending',lease_token=NULL,lease_until=NULL,run_after=clock_timestamp() WHERE id=$1", [f.job.id]);
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    await runWorker(pool, null, network, { metrikaConfig: config, signal: controller.signal, heartbeat: async () => undefined,
      log: message => { messages.push(message); if (message.startsWith("Проверка передачи оплаты завершена")) controller.abort(); } });
  } finally { clearTimeout(timeout); }
  expect(await state(f)).toMatchObject({ state: "uploaded", attempts: 1, job_state: "succeeded" });
  expect(messages.some(message => message.startsWith("Проверка передачи оплаты завершена"))).toBe(true);
  expect(messages.some(message => message === "Проверка бюджета завершена.")).toBe(false);
  expect(network.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
}, 30000);

it("не сокращает срок ожидания Метрики после явного ограничения квоты", async () => {
  const f = await fixture(), network = provider(f, async () => new Response("{}", { status: 429, headers: { "Retry-After": "180" } }));
  expect(await new CustomerProjectionWorker(pool, config, network).run(f.job)).toBe(false);
  expect(await state(f)).toMatchObject({ state: "rejected", attempts: 1, job_state: "pending" });
  expect(Number((await pool.query("SELECT extract(epoch FROM run_after-clock_timestamp()) seconds FROM jobs WHERE id=$1", [f.job.id])).rows[0].seconds)).toBeGreaterThan(170);
});

it("недоступный журнал сохраняет неизвестный исход вместо нового POST", async () => {
  const f = await fixture(); await f.service.authorize(f.job);
  const network = provider(f, async () => new Response("{}", { status: 503 }));
  expect(await new CustomerProjectionWorker(pool, config, network).run(f.job)).toBe(false);
  expect(await state(f)).toMatchObject({ state: "unknown", attempts: 1, job_state: "pending" });
  expect(network.mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
});

it("предварительная проверка читает точный источник без попытки отправки", async () => {
  const f = await fixture(), source = await f.service.preflight(f.job);
  expect(source).toMatchObject({ kind: "ready", counterId: 81, website: f.origin, timeZone: "Europe/Moscow", goalId: 103, eventName: f.eventName });
  expect(await state(f)).toMatchObject({ state: "prepared", attempts: 0 });
});

it("отправляет неизменную строку один раз и завершает собственную задачу", async () => {
  const f = await fixture(), network = provider(f), worker = new CustomerProjectionWorker(pool, config, network);
  expect(await worker.run(f.job)).toBe(true);
  expect(await state(f)).toMatchObject({ state: "uploaded", job_state: "succeeded", attempts: 1 });
  expect(network.mock.calls.filter(([url]) => String(url).includes("/upload?")).length).toBe(1);
  expect((await pool.query("SELECT upload_id FROM customer_projection_observations WHERE projection_id=$1", [f.prepared.id])).rows[0]?.upload_id).toBe("9007199254740993");
});

it("без конфигурации Метрики не расходует допуск и не вызывает сеть", async () => {
  const f = await fixture(), network = provider(f);
  expect(await new CustomerProjectionWorker(pool, null, network).run(f.job)).toBe(false);
  expect(network).not.toHaveBeenCalled(); expect(await state(f)).toMatchObject({ state: "prepared", job_state: "pending", attempts: 0 });
});

it("ошибка предварительного чтения не разрешает POST и оставляет безопасный повтор", async () => {
  const f = await fixture(), network = vi.fn<typeof fetch>(async () => json({}, 403));
  expect(await new CustomerProjectionWorker(pool, config, network).run(f.job)).toBe(false);
  expect(await state(f)).toMatchObject({ state: "prepared", attempts: 0, job_state: "pending" });
  expect(network.mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
});

it("изменение истории во время предварительного чтения отменяет отправку", async () => {
  const f = await fixture(), base = provider(f);
  const network: typeof fetch = async (url, init) => {
    const response = await base(url, init);
    if (new URL(String(url)).pathname.endsWith("/goals")) await f.history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId: f.paid.customerId!, testMode: false, classification: "existing", expectedRevision: 1, expectedFirstPayment: { leadId: f.paid.id, paidAt: f.paidAt } });
    return response;
  };
  expect(await new CustomerProjectionWorker(pool, config, network).run(f.job)).toBe(true);
  expect(await state(f)).toMatchObject({ state: "canceled", attempts: 0 });
  expect(base.mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
});

it("потерянный ответ сохраняет unknown; новое право читает полный журнал без второго POST", async () => {
  const f = await fixture(), network = provider(f, async () => { throw Error("Lost response"); });
  expect(await new CustomerProjectionWorker(pool, config, network).run(f.job)).toBe(false);
  expect(await state(f)).toMatchObject({ state: "unknown", attempts: 1, job_state: "pending" });
  const fillers = Array.from({ length: 100 }, (_, i) => row(f, { id: String(i + 1), comment: `other${i}` }));
  const journal = provider(f, async url => {
    expect(url.pathname.endsWith("/uploadings")).toBe(true);
    return json({ uploadings: url.searchParams.get("offset") === "0" ? fillers : [row(f)] });
  });
  expect(await new CustomerProjectionWorker(pool, config, journal).run(await reclaim(f))).toBe(true);
  expect(await state(f)).toMatchObject({ state: "uploaded", attempts: 1, job_state: "succeeded" });
  expect(journal.mock.calls.filter(([url]) => String(url).includes("/uploadings?")).length).toBe(2);
  expect(journal.mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
});

it.each(["absent", "duplicate", "wrong_type", "wrong_count", "old_time", "repeated_page", "incomplete"])("сверка %s не доказывает результат и никогда не посылает снова", async mode => {
  const f = await fixture(); await f.service.authorize(f.job);
  const network = provider(f, async url => {
    let rows: ReturnType<typeof row>[] = [];
    if (mode === "duplicate") rows = [row(f), row(f, { id: "9007199254740994" })];
    if (mode === "wrong_type") rows = [row(f, { client_id_type: "YCLID" })];
    if (mode === "wrong_count") rows = [row(f, { source_quantity: 2, line_quantity: 2 })];
    if (mode === "old_time") rows = [row(f, { create_time: "2020-01-01T00:00:00Z" })];
    if (mode === "repeated_page") rows = Array.from({ length: 100 }, (_, i) => row(f, { id: String(i + 1), comment: "other" }));
    if (mode === "incomplete") rows = Array.from({ length: 100 }, (_, i) => row(f, { id: String(Number(url.searchParams.get("offset")) + i + 1), comment: "other" }));
    return json({ uploadings: rows });
  });
  expect(await new CustomerProjectionWorker(pool, config, network).run(f.job)).toBe(false);
  expect(await state(f)).toMatchObject({ state: "unknown", attempts: 1 });
  expect(network.mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
  expect(network.mock.calls.length).toBeLessThanOrEqual(22);
});

it("явный отказ сохраняется отдельно и допускает только новое право", async () => {
  const f = await fixture(), network = provider(f, async () => json({}, 429)), worker = new CustomerProjectionWorker(pool, config, network);
  expect(await worker.run(f.job)).toBe(false); expect(await state(f)).toMatchObject({ state: "rejected", attempts: 1 });
  expect(await new CustomerProjectionWorker(pool, config, provider(f)).run(await reclaim(f))).toBe(true);
  expect(await state(f)).toMatchObject({ state: "uploaded", attempts: 2 });
});

it("поздний успех сохраняется после потери права, чужая задача не завершается", async () => {
  const f = await fixture(), network = provider(f, async () => {
    await pool.query("UPDATE jobs SET lease_token=$2 WHERE id=$1", [f.job.id, randomUUID()]);
    return json({ uploading: row(f) });
  });
  expect(await new CustomerProjectionWorker(pool, config, network).run(f.job)).toBe(false);
  expect(await state(f)).toMatchObject({ state: "uploaded", attempts: 1, job_state: "running" });
});
