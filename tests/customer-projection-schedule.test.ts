import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { encryptToken } from "../src/server/auth/token-crypto";
import { CustomerLedger } from "../src/server/analytics/customer-ledger";
import { CustomerHistory } from "../src/server/analytics/customer-history";
import { CustomerProjections } from "../src/server/analytics/customer-projections";
import { CustomerProjectionWorker } from "../src/server/analytics/customer-projection-worker";
import { CustomerProjectionSchedule } from "../src/server/analytics/customer-projection-schedule";
import { claimJob, failJob, type Job } from "../src/server/jobs/store";
import { runWorker } from "../src/server/jobs/worker-loop";
import { leadCollectionFixture } from "./helpers/lead-collection-fixture";

let pool: Pool; const owners: string[] = [], key = Buffer.alloc(32, 41).toString("base64");
const config = { clientId: "fixture", clientSecret: "fixture", encryptionKey: key };
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: url, max: 8 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { for (const owner of owners.splice(0)) await pool.query('DELETE FROM "user" WHERE id=$1', [owner]); });
afterAll(async () => { await pool?.end(); });

async function fixture(goal = false) {
  const f = await leadCollectionFixture(pool, owners), ledger = new CustomerLedger(pool, key), history = new CustomerHistory(pool, key), projections = new CustomerProjections(pool, key);
  await pool.query("UPDATE metrika_connections SET tokens_envelope=$2 WHERE business_id=$1", [f.business, encryptToken(JSON.stringify({ accessToken: "fixture-auto-projection-token" }), `${f.owner}:metrika:${f.business}:tokens:${f.connection}`, key)]);
  let number = 0;
  const add = async (classification: "new" | "existing" | "unknown" = "new", testMode = false, reference?: string, paidAt = new Date(Date.now() - 3600000).toISOString()) => {
    number++;
    const lead = await ledger.receive(f.owner, f.business, { operationId: randomUUID(), externalId: randomUUID(), testMode, occurredAt: new Date(Date.now() - 7200000).toISOString(), clientId: String(9007199254740993n + BigInt(number)) });
    const paid = await ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt, customer: { reference: reference ?? `customer-${number}` } });
    await history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId: paid.customerId!, testMode, classification, expectedRevision: reference ? 1 : 0, expectedFirstPayment: { leadId: paid.id, paidAt } });
    return { personId: paid.customerId!, paid, paidAt };
  };
  const first = await add();
  const eventName = `shturman_first_paid_${f.business.replaceAll("-", "")}`;
  if (goal) await pool.query("INSERT INTO analytics_operations(id,business_id,owner_id,kind,source_id,website,target_counter_id,request_input,request_payload,request_hash,state,claim_token,source_token_hash,may_have_applied,provider_id,reason) VALUES($1,$2,$3,'paid_goal',$4,$5,81,$6,'{}',$7,'verified',$8,$7,true,103,'verified')", [randomUUID(), f.business, f.owner, f.connection, f.origin, JSON.stringify({ eventName }), "0".repeat(64), randomUUID()]);
  return { ...f, ...first, add, ledger, history, projections, eventName, goal, schedule: new CustomerProjectionSchedule(pool, config) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function claim(kind: Job["kind"]) {
  const job = await claimJob(pool); expect(job?.kind).toBe(kind); if (!job) throw Error("Expected queued job"); return job;
}
const json = (body: unknown) => new Response(JSON.stringify(body));
function provider(f: Fixture, loseGoalResponse = false) {
  let created = f.goal, uploads = 0;
  const goal = () => ({ id: 103, name: "Первый оплаченный новый клиент — Штурман", type: "action", conditions: [{ type: "exact", url: f.eventName }] });
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input)); expect(url.origin).toBe("https://api-metrika.yandex.net");
    if (url.pathname === "/management/v1/counter/81") return json({ counter: { id: 81, name: "Сайт", site: new URL(f.origin).hostname, code: "fixture-counter-code", permission: "own", status: "Active", time_zone_name: "Europe/Moscow" } });
    if (url.pathname.endsWith("/goals")) {
      if (init?.method === "POST") {
        if (loseGoalResponse) throw Error("Lost goal response");
        created = true; return json({ goal: goal() });
      }
      return json({ goals: created ? [goal()] : [] });
    }
    if (url.pathname.endsWith("/upload")) {
      uploads++;
      return json({ uploading: { id: String(9007199254740993n + BigInt(uploads)), create_time: new Date().toISOString(), source_quantity: 1, line_quantity: 1, type: "BASIC", comment: url.searchParams.get("comment"), client_id_type: "CLIENT_ID", status: "PROCESSED" } });
    }
    throw Error("Unexpected request");
  });
}

it("удалённый бизнес не блокирует завершение и восстановление общей очереди", async () => {
  const f = await fixture(); await f.schedule.schedule(); const job = await claim("customer_projection_setup");
  await pool.query("DELETE FROM businesses WHERE id=$1 AND owner_id=$2", [f.business, f.owner]);
  expect(await failJob(pool, job)).toBe(true);
  await pool.query("UPDATE jobs SET run_after=clock_timestamp() WHERE id=$1", [job.id]);
  const resumed = await claim("customer_projection_setup");
  await pool.query("UPDATE jobs SET attempts=max_attempts,lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [resumed.id]);
  expect(await claimJob(pool)).toBeNull();
  expect((await pool.query("SELECT state FROM jobs WHERE id=$1", [job.id])).rows[0].state).toBe("failed");
});

it("истёкшее во время ожидания подключения право не оставляет подготовленной передачи", async () => {
  const f = await fixture(true); await f.schedule.schedule(); const job = await claim("customer_projection_setup");
  await pool.query("UPDATE jobs SET lease_until=clock_timestamp()+interval '2 seconds' WHERE id=$1", [job.id]);
  const blocker = await pool.connect(); let released = false;
  await blocker.query("BEGIN");
  const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() pid")).rows[0]!.pid;
  await blocker.query("SELECT id FROM metrika_connections WHERE id=$1 FOR UPDATE", [f.connection]);
  const finished = f.projections.prepareForJob(job).then(() => null, error => String(error.message));
  try {
    let blocked = false;
    for (let i = 0; i < 50; i++) {
      blocked = (await pool.query<{ blocked: boolean }>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))) blocked", [pid])).rows[0]!.blocked;
      if (blocked) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(blocked).toBe(true);
    while (!(await pool.query<{ expired: boolean }>("SELECT lease_until<clock_timestamp() expired FROM jobs WHERE id=$1", [job.id])).rows[0]!.expired) await new Promise(resolve => setTimeout(resolve, 20));
    await blocker.query("COMMIT"); released = true;
    expect(await finished).toContain("Право обработки задачи");
    expect((await pool.query("SELECT count(*)::int count FROM customer_projections")).rows[0].count).toBe(0);
    expect((await pool.query("SELECT count(*)::int count FROM jobs WHERE kind='customer_projection'")).rows[0].count).toBe(0);
    expect((await pool.query("SELECT count(*)::int count FROM audit_events WHERE kind='customer_projection_prepared'")).rows[0].count).toBe(0);
  } finally { if (!released) await blocker.query("ROLLBACK"); blocker.release(); await finished; }
}, 10000);

it("явно отклонённая цель не запускается снова после фоновой задержки", async () => {
  const f = await fixture(), base = provider(f);
  const network = vi.fn<typeof fetch>(async (url, init) => new URL(String(url)).pathname.endsWith("/goals") && init?.method === "POST" ? new Response("{}", { status: 400 }) : base(url, init));
  await f.schedule.schedule(); const job = await claim("customer_projection_setup");
  expect(await new CustomerProjectionWorker(pool, config, network).run(job)).toBe(true);
  expect((await pool.query("SELECT state FROM analytics_operations WHERE kind='paid_goal'")).rows[0].state).toBe("rejected");
  await pool.query("UPDATE jobs SET finished_at=clock_timestamp()-interval '16 minutes',run_after=clock_timestamp()-interval '1 minute' WHERE id=$1", [job.id]);
  expect(await f.schedule.schedule()).toEqual({ created: 0, recoveredPreparations: 0, recoveredTransfers: 0 });
  expect(network.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});

it("появившаяся более ранняя оплата делает прежнее подтверждение непригодным", async () => {
  const f = await fixture();
  const lead = await f.ledger.receive(f.owner, f.business, { operationId: randomUUID(), externalId: randomUUID(), testMode: false, occurredAt: new Date(Date.now() - 10800000).toISOString(), clientId: "9007199254740999" });
  await f.ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt: new Date(Date.now() - 5400000).toISOString(), customer: { reference: "customer-1" } });
  expect((await f.schedule.schedule()).created).toBe(0);
});

it("исчерпанная подготовка получает новое право только после сохранённой задержки", async () => {
  const f = await fixture(); await f.schedule.schedule(); const job = await claim("customer_projection_setup");
  await pool.query("UPDATE jobs SET attempts=max_attempts WHERE id=$1", [job.id]); await failJob(pool, job);
  expect((await f.schedule.schedule()).recoveredPreparations).toBe(0);
  await pool.query("UPDATE jobs SET finished_at=clock_timestamp()-interval '16 minutes',run_after=clock_timestamp()+interval '1 hour' WHERE id=$1", [job.id]);
  expect((await f.schedule.schedule()).recoveredPreparations).toBe(0);
  await pool.query("UPDATE jobs SET run_after=clock_timestamp()-interval '1 minute' WHERE id=$1", [job.id]);
  expect((await f.schedule.schedule()).recoveredPreparations).toBe(1);
  const resumed = await claim("customer_projection_setup"); expect(resumed.id).toBe(job.id); expect(resumed.lease_token).not.toBe(job.lease_token);
  expect(resumed.payload).toEqual(job.payload);
});

it("живое право передачи не сбрасывается планировщиком", async () => {
  const f = await fixture(true); await f.projections.prepare(f.owner, f.business, { personId: f.personId, testMode: false });
  const job = await claim("customer_projection");
  expect(await f.schedule.schedule()).toEqual({ created: 0, recoveredPreparations: 0, recoveredTransfers: 0 });
  expect((await pool.query("SELECT lease_token,state,attempts FROM jobs WHERE id=$1", [job.id])).rows[0]).toMatchObject({ lease_token: job.lease_token, state: "running", attempts: 1 });
});

it("другой человек того же владельца не подменяет payload живой подготовки", async () => {
  const f = await fixture(true), second = await f.add(); await f.schedule.schedule();
  const job = await claim("customer_projection_setup"), payload = job.payload as { personId: string };
  const personId = payload.personId === f.personId ? second.personId : f.personId;
  await expect(f.projections.prepareForJob({ ...job, payload: { businessId: f.business, personId } })).rejects.toThrow();
  expect((await pool.query("SELECT count(*)::int count FROM customer_projections")).rows[0].count).toBe(0);
});

it("настоящая ошибка вставки задачи отменяет постановку и допускает чистый повтор", async () => {
  const f = await fixture(), suffix = f.owner.replaceAll("-", ""), name = "schedule_fail_" + suffix;
  await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id='${f.owner}' THEN RAISE EXCEPTION 'fixture schedule failure'; END IF; RETURN NEW; END $$`);
  await pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  try {
    await expect(f.schedule.schedule()).rejects.toThrow();
    expect((await pool.query("SELECT count(*)::int count FROM jobs WHERE kind='customer_projection_setup'")).rows[0].count).toBe(0);
  } finally { await pool.query(`DROP TRIGGER ${name} ON jobs`); await pool.query(`DROP FUNCTION ${name}()`); }
  expect((await f.schedule.schedule()).created).toBe(1);
});

it("автоматически обнаруживает подтверждённую первую оплату и не дублирует две конкурентные постановки", async () => {
  const f = await fixture(), results = await Promise.all([f.schedule.schedule(), f.schedule.schedule()]);
  expect(results.reduce((sum, item) => sum + item.created, 0)).toBe(1);
  const rows = await pool.query("SELECT owner_id,payload FROM jobs WHERE kind='customer_projection_setup'");
  expect(rows.rows).toEqual([{ owner_id: f.owner, payload: { businessId: f.business, personId: f.personId } }]);
  expect((await f.schedule.schedule()).created).toBe(0);
});

it("без собственной конфигурации не ставит подготовку", async () => {
  await fixture(); expect(await new CustomerProjectionSchedule(pool, null).schedule()).toEqual({ created: 0, recoveredPreparations: 0, recoveredTransfers: 0 });
  expect((await pool.query("SELECT count(*)::int count FROM jobs WHERE kind='customer_projection_setup'")).rows[0].count).toBe(0);
});

it("прежний, неизвестный и тестовый человек не становятся кандидатами", async () => {
  const f = await fixture(); await f.add("existing"); await f.add("unknown"); await f.add("new", true);
  expect((await f.schedule.schedule()).created).toBe(1);
  expect((await pool.query("SELECT payload->>'personId' person FROM jobs WHERE kind='customer_projection_setup'")).rows).toEqual([{ person: f.personId }]);
});

it("следующий проход доходит до людей после первых ста", async () => {
  const f = await fixture(); for (let i = 1; i < 101; i++) await f.add();
  expect((await f.schedule.schedule()).created).toBe(100);
  expect((await f.schedule.schedule()).created).toBe(1);
  expect((await pool.query("SELECT count(*)::int count FROM jobs WHERE kind='customer_projection_setup'")).rows[0].count).toBe(101);
}, 120000);

it("новое назначение не принимает чужого человека и защищает свой payload от изменения", async () => {
  const f = await fixture(), other = await fixture(); await f.schedule.schedule();
  await expect(pool.query("INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload) VALUES($1,$2,'customer_projection_setup',$3,$4)", [randomUUID(), f.owner, `customer-projection-setup:${other.personId}`, JSON.stringify({ businessId: other.business, personId: other.personId })])).rejects.toThrow();
  const job = await claim("customer_projection_setup");
  await expect(pool.query("UPDATE jobs SET payload=$2 WHERE id=$1", [job.id, JSON.stringify({ businessId: f.business, personId: randomUUID() })])).rejects.toThrow();
});

it("защищённая подготовка не принимает просроченную задачу и не оставляет намерение", async () => {
  const f = await fixture(true); await f.schedule.schedule(); const job = await claim("customer_projection_setup");
  await pool.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [job.id]);
  await expect(f.projections.prepareForJob(job)).rejects.toThrow();
  expect((await pool.query("SELECT count(*)::int count FROM customer_projections")).rows[0].count).toBe(0);
});

it("подмена собственного бизнес-контекста в полученной задаче не создаёт передачу", async () => {
  const f = await fixture(true), other = await fixture(true); await f.schedule.schedule();
  const job = await claim("customer_projection_setup"), foreign = job.owner_id === f.owner ? other : f;
  await expect(new CustomerProjections(pool, key).prepareForJob({ ...job, payload: { businessId: foreign.business, personId: foreign.personId } })).rejects.toThrow();
  expect((await pool.query("SELECT count(*)::int count FROM customer_projections")).rows[0].count).toBe(0);
});

it("обычная очередь без Директа сама готовит одну цель двум людям и отправляет две первые оплаты", async () => {
  const f = await fixture(); await f.add(); const network = provider(f), controller = new AbortController(); let completed = 0;
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    await runWorker(pool, null, network, { metrikaConfig: config, signal: controller.signal, heartbeat: async () => undefined, log: message => { if (message.startsWith("Проверка передачи оплаты завершена") && ++completed === 2) controller.abort(); } });
  } finally { clearTimeout(timeout); }
  expect(completed).toBe(2);
  expect((await pool.query("SELECT state FROM customer_projections ORDER BY id")).rows).toEqual([{ state: "uploaded" }, { state: "uploaded" }]);
  expect(network.mock.calls.filter(([url, init]) => new URL(String(url)).pathname.endsWith("/goals") && init?.method === "POST")).toHaveLength(1);
  expect(network.mock.calls.filter(([url, init]) => new URL(String(url)).pathname.endsWith("/upload") && init?.method === "POST")).toHaveLength(2);
}, 60000);

it("неизвестный ответ создания цели сверяется с тем же номером и не разрешает второй POST", async () => {
  const f = await fixture(), network = provider(f, true), worker = new CustomerProjectionWorker(pool, config, network);
  await f.schedule.schedule(); let job = await claim("customer_projection_setup");
  expect(await worker.run(job)).toBe(false);
  const before = (await pool.query("SELECT id,state FROM analytics_operations WHERE kind='paid_goal'")).rows;
  expect(before).toHaveLength(1); expect(before[0].state).toBe("unknown");
  await pool.query("UPDATE jobs SET run_after=clock_timestamp() WHERE id=$1", [job.id]); job = await claim("customer_projection_setup");
  expect(await worker.run(job)).toBe(false);
  expect((await pool.query("SELECT id,state FROM analytics_operations WHERE kind='paid_goal'")).rows).toEqual(before);
  expect(network.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  expect((await pool.query("SELECT count(*)::int count FROM customer_projections")).rows[0].count).toBe(0);
});

it.each(["prepared", "unknown"] as const)("исчерпанная передача %s восстанавливает прежнюю задачу после задержки без изменения снимка", async mode => {
  const f = await fixture(true), prepared = await f.projections.prepare(f.owner, f.business, { personId: f.personId, testMode: false });
  if (prepared.state === "not_eligible") throw Error("Expected preparation");
  const job = await claim("customer_projection");
  if (mode === "unknown") { const sent = await f.projections.authorize(job); if (sent.kind !== "send") throw Error("Expected permission"); await f.projections.observe(f.owner, f.business, sent.attemptId, { kind: "unknown", source: "post" }); }
  const frozen = (await pool.query("SELECT to_jsonb(i) snapshot FROM customer_projection_inputs i WHERE id=$1", [prepared.inputId])).rows[0].snapshot;
  await pool.query("UPDATE jobs SET attempts=max_attempts WHERE id=$1", [job.id]); expect(await failJob(pool, job)).toBe(true);
  expect((await f.schedule.schedule()).recoveredTransfers).toBe(0);
  await pool.query("UPDATE jobs SET finished_at=clock_timestamp()-interval '16 minutes',run_after=clock_timestamp()+interval '1 hour' WHERE id=$1", [job.id]);
  expect((await f.schedule.schedule()).recoveredTransfers).toBe(0);
  await pool.query("UPDATE jobs SET run_after=clock_timestamp()-interval '1 minute' WHERE id=$1", [job.id]);
  expect((await f.schedule.schedule()).recoveredTransfers).toBe(1);
  const resumed = await claim("customer_projection"); expect(resumed.id).toBe(job.id);
  expect((await f.projections.authorize(resumed)).kind).toBe(mode === "prepared" ? "send" : "reconcile");
  expect((await pool.query("SELECT to_jsonb(i) snapshot FROM customer_projection_inputs i WHERE id=$1", [prepared.inputId])).rows[0].snapshot).toEqual(frozen);
});

it("сохранённая принятая загрузка не возвращается в отправку при исчерпанной задаче", async () => {
  const f = await fixture(true); await f.projections.prepare(f.owner, f.business, { personId: f.personId, testMode: false });
  const job = await claim("customer_projection"), grant = await f.projections.authorize(job); if (grant.kind !== "send") throw Error("Expected permission");
  await f.projections.observe(f.owner, f.business, grant.attemptId, { kind: "uploaded", uploadId: "9007199254740993", source: "post" });
  await pool.query("UPDATE jobs SET attempts=max_attempts WHERE id=$1", [job.id]); await failJob(pool, job);
  await pool.query("UPDATE jobs SET finished_at=clock_timestamp()-interval '16 minutes',run_after=clock_timestamp()-interval '1 minute' WHERE id=$1", [job.id]);
  expect(await f.schedule.schedule()).toEqual({ created: 0, recoveredPreparations: 0, recoveredTransfers: 0 });
  expect((await pool.query("SELECT state,attempts FROM jobs WHERE id=$1", [job.id])).rows[0]).toMatchObject({ state: "failed", attempts: 5 });
});
