import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { encryptToken } from "../src/server/auth/token-crypto";
import { finishJob, type Job } from "../src/server/jobs/store";
import { runWorker } from "../src/server/jobs/worker-loop";
import { CustomerAttributionSourceChecks } from "../src/server/analytics/customer-attribution-source-checks";
import { CustomerAttributionSourceWorker } from "../src/server/analytics/customer-attribution-source-worker";
import { projectionStatusFixture } from "./helpers/projection-status-fixture";

let pool: Pool; const owners: string[] = [], key = Buffer.alloc(32, 70).toString("base64"), config = { clientId: "fixture", clientSecret: "fixture", encryptionKey: key };
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 6 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

async function fixture(prepare = true) {
  const f = await projectionStatusFixture(pool, owners, key), sent = await f.uploaded(); await finishJob(pool, sent.job);
  const service = new CustomerAttributionSourceChecks(pool, key);
  const regrant = async () => {
    const connection = randomUUID();
    await pool.query("UPDATE metrika_connections SET id=$3,tokens_envelope=$4 WHERE owner_id=$1 AND business_id=$2", [f.owner, f.business, connection,
      encryptToken(JSON.stringify({ accessToken: "fixture-source-new-token" }), `${f.owner}:metrika:${f.business}:tokens:${connection}`, key)]);
    return connection;
  };
  await regrant();
  const check = prepare ? await service.prepare(f.owner, f.business, sent.prepared.id) : null;
  const claim = async (id = check!.id) => (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=(SELECT job_id FROM customer_attribution_source_checks WHERE id=$1) RETURNING id,owner_id,kind,payload,lease_token,attempts", [id, randomUUID()])).rows[0]!;
  const counter = { id: 81, name: "Fixture", code: "fixture-counter-code", site: f.origin, status: "Active" as const, permission: "edit" as const, time_zone_name: "Europe/Moscow" };
  const goals = [
    { id: 102, name: "Renamed lead goal", type: "action", status: "Active", conditions: [{ type: "exact", url: `shturman_lead_${f.business.replaceAll("-", "")}` }] },
    { id: 103, name: "Renamed payment goal", type: "action", status: "Active", conditions: [{ type: "exact", url: `shturman_first_paid_${f.business.replaceAll("-", "")}` }] },
  ];
  return { ...f, ...sent, service, regrant, check, claim, counter, goals };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function provider(f: Fixture, options: { counter?: Record<string, unknown>; goals?: unknown[]; status?: number; afterGoals?: () => Promise<void>; beforeCounter?: () => Promise<void> } = {}) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input)); expect(url.origin).toBe("https://api-metrika.yandex.net"); expect(init?.method).toBe("GET"); expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init?.headers).get("Authorization")).toBe("OAuth fixture-source-new-token");
    if (options.status) return Response.json({ errors: [] }, { status: options.status, headers: { "Retry-After": "90" } });
    if (url.pathname === "/management/v1/counter/81") { await options.beforeCounter?.(); return Response.json({ counter: { ...f.counter, ...options.counter } }); }
    if (url.pathname === "/management/v1/counter/81/goals") { expect(url.searchParams.get("useDeleted")).toBe("false"); await options.afterGoals?.(); return Response.json({ goals: options.goals ?? f.goals }); }
    throw Error("Unexpected source-check URL");
  });
}

it("новое разрешение подтверждается двумя GET и не создаёт вторую передачу оплаты", async () => {
  const f = await fixture(), api = provider(f);
  expect(await f.service.read(f.owner, f.business, f.check!.id)).toMatchObject({ state: "checking", current: false });
  expect(await new CustomerAttributionSourceWorker(pool, config, api).run(await f.claim())).toBe(true);
  expect(api).toHaveBeenCalledTimes(2);
  expect(await f.service.read(f.owner, f.business, f.check!.id)).toMatchObject({ state: "verified", current: true, historicalOutcome: "verified" });
  expect(await f.service.prepare(f.owner, f.business, f.prepared.id)).toEqual(f.check);
  expect((await pool.query("SELECT count(*) FROM customer_projection_attempts WHERE projection_id=$1", [f.prepared.id])).rows[0].count).toBe("1");
  expect((await pool.query("SELECT count(*) FROM customer_attribution_source_reads WHERE check_id=$1", [f.check!.id])).rows[0].count).toBe("1");
  expect(JSON.stringify(await f.service.read(f.owner, f.business, f.check!.id))).not.toMatch(/token|goals|ClientId|9007199254740993/i);
  await expect(pool.query("UPDATE customer_attribution_source_observations SET outcome='denied' WHERE check_id=$1", [f.check!.id])).rejects.toThrow();
});

it.each([
  { counter: { site: "https://different.example" }, expectedOutcome: "mismatch" },
  { counter: { site: "https://unwanted@collection.example.test" }, expectedOutcome: "mismatch" },
  { counter: { permission: "view" }, expectedOutcome: "denied" },
  { counter: { status: "Deleted" }, expectedOutcome: "denied" },
  { counter: { time_zone_name: "UTC" }, expectedOutcome: "mismatch" },
])("не подтверждает другой счётчик или доступ: $counter", async ({ counter, expectedOutcome }) => {
  const f = await fixture(), api = provider(f, { counter });
  expect(await new CustomerAttributionSourceWorker(pool, config, api).run(await f.claim())).toBe(true);
  expect(await f.service.read(f.owner, f.business, f.check!.id)).toMatchObject({ state: "attention", current: false, historicalOutcome: expectedOutcome });
});

it.each([{ variant: "missing" }, { variant: "archived" }, { variant: "deleted" }, { variant: "unknown" }, { variant: "target" }, { variant: "type" }, { variant: "condition" }, { variant: "extra" }])("отказывает изменённой исходной цели: $variant", async ({ variant }) => {
  const f = await fixture(), goals = structuredClone(f.goals), goal = goals[1]!;
  if (variant === "missing") goals.pop();
  if (variant === "archived") goal.status = "Archived";
  if (variant === "deleted") goal.status = "Deleted";
  if (variant === "unknown") Object.assign(goal, { status: undefined });
  if (variant === "target") goal.conditions[0]!.url = "different_event";
  if (variant === "type") goal.type = "url";
  if (variant === "condition") goal.conditions[0]!.type = "contain";
  if (variant === "extra") goal.conditions.push({ type: "exact", url: "extra_event" });
  expect(await new CustomerAttributionSourceWorker(pool, config, provider(f, { goals })).run(await f.claim())).toBe(true);
  expect(await f.service.read(f.owner, f.business, f.check!.id)).toMatchObject({ state: "attention", current: false, historicalOutcome: "mismatch" });
});

it.each([{ status: 401 }, { status: 403 }])("отказ $status сохраняет историю, не отключая новое подключение", async ({ status }) => {
  const f = await fixture();
  expect(await new CustomerAttributionSourceWorker(pool, config, provider(f, { status })).run(await f.claim())).toBe(true);
  expect(await f.service.read(f.owner, f.business, f.check!.id)).toMatchObject({ state: "attention", historicalOutcome: "denied" });
  expect((await pool.query("SELECT status FROM metrika_connections WHERE business_id=$1", [f.business])).rows[0].status).toBe("connected");
});

it("квота сохраняет неизвестный исход и отложенный повтор", async () => {
  const f = await fixture(), job = await f.claim();
  expect(await new CustomerAttributionSourceWorker(pool, config, provider(f, { status: 429 })).run(job)).toBe(false);
  expect(await f.service.read(f.owner, f.business, f.check!.id)).toMatchObject({ state: "checking", historicalOutcome: "unknown" });
  expect((await pool.query("SELECT state,run_after>clock_timestamp()+interval '80 seconds' delayed FROM jobs WHERE id=$1", [job.id])).rows[0]).toEqual({ state: "pending", delayed: true });
});

it("поздний положительный ответ старого разрешения остаётся только историческим", async () => {
  const f = await fixture(), api = provider(f, { afterGoals: async () => { await f.regrant(); } });
  expect(await new CustomerAttributionSourceWorker(pool, config, api).run(await f.claim())).toBe(false);
  expect(await f.service.read(f.owner, f.business, f.check!.id)).toMatchObject({ state: "stale", current: false, historicalOutcome: "verified" });
  expect((await pool.query("SELECT accepted FROM customer_attribution_source_observations WHERE check_id=$1", [f.check!.id])).rows[0].accepted).toBe(false);
  const next = await f.service.prepare(f.owner, f.business, f.prepared.id); expect(next.id).not.toBe(f.check!.id);
});

it("изменение истории перед сохранением запрещает положительный результат", async () => {
  const f = await fixture();
  const api = provider(f, { afterGoals: async () => {
    const h = (await pool.query<{ revision: number }>("SELECT revision FROM customer_history_states WHERE person_id=$1", [f.personId])).rows[0]!;
    await f.history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId: f.personId, testMode: false, classification: "existing", expectedRevision: h.revision, expectedFirstPayment: { leadId: f.paid.id, paidAt: f.paidAt } });
  } });
  expect(await new CustomerAttributionSourceWorker(pool, config, api).run(await f.claim())).toBe(false);
  expect(await f.service.read(f.owner, f.business, f.check!.id)).toMatchObject({ state: "stale", current: false, historicalOutcome: "verified" });
});

it("смена разрешения после первого GET не допускает второй GET", async () => {
  const f = await fixture(), api = provider(f, { beforeCounter: async () => { await f.regrant(); } });
  expect(await new CustomerAttributionSourceWorker(pool, config, api).run(await f.claim())).toBe(false);
  expect(api).toHaveBeenCalledTimes(1);
  expect(await f.service.read(f.owner, f.business, f.check!.id)).toMatchObject({ state: "stale", current: false });
});

it("потерянная аренда задачи не публикует поздний положительный ответ", async () => {
  const f = await fixture(), job = await f.claim();
  const api = provider(f, { afterGoals: async () => { await pool.query("UPDATE jobs SET lease_token=$2 WHERE id=$1", [job.id, randomUUID()]); } });
  expect(await new CustomerAttributionSourceWorker(pool, config, api).run(job)).toBe(false);
  expect((await pool.query("SELECT outcome,accepted FROM customer_attribution_source_observations WHERE check_id=$1", [f.check!.id])).rows[0]).toEqual({ outcome: "verified", accepted: false });
  expect((await f.service.read(f.owner, f.business, f.check!.id)).current).toBe(false);
});

it("владелец и собственный допуск обязательны, идентичность задачи неизменяема", async () => {
  const f = await fixture(), foreign = await fixture(), job = await f.claim();
  await expect(f.service.read(foreign.owner, f.business, f.check!.id)).rejects.toThrow();
  await expect(f.service.read(foreign.owner, foreign.business, f.check!.id)).rejects.toThrow();
  await expect(f.service.observe(job, randomUUID(), { kind: "denied" })).rejects.toThrow();
  await expect(pool.query("UPDATE jobs SET payload='{}' WHERE id=$1", [job.id])).rejects.toThrow();
  await expect(pool.query("INSERT INTO customer_attribution_source_observations(id,check_id,owner_id,business_id,read_id,outcome,accepted,response,observation_hash) VALUES($1,$2,$3,$4,$5,'verified',true,'{}',$6)",
    [randomUUID(), f.check!.id, f.owner, f.business, randomUUID(), "0".repeat(64)])).rejects.toThrow();
});

it("два назначения создают одну задачу и планировщик не дублирует её", async () => {
  const f = await fixture(false);
  const [a, b] = await Promise.all([f.service.prepare(f.owner, f.business, f.prepared.id), f.service.prepare(f.owner, f.business, f.prepared.id)]);
  expect(a).toEqual(b); await f.service.schedule(4);
  expect((await pool.query("SELECT count(*) FROM customer_attribution_source_checks WHERE input_id=$1", [f.prepared.inputId])).rows[0].count).toBe("1");
});

async function historicalCheck(f: Fixture, minutes: number) {
  // Insert an internally consistent historical fixture; never change existing facts or the database clock.
  const id = randomUUID(), job = randomUUID();
  await pool.query("INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload) VALUES($1,$2,'customer_attribution_source',$3,$4)", [job, f.owner, `customer-attribution-source:${id}`, JSON.stringify({ businessId: f.business, checkId: id })]);
  await pool.query(`INSERT INTO customer_attribution_source_checks(id,owner_id,business_id,projection_id,input_id,source_hash,generation,connection_id,token_hash,token_expires_at,job_id,created_at)
    SELECT $2,owner_id,business_id,projection_id,input_id,source_hash,generation+1,connection_id,token_hash,token_expires_at,$3,clock_timestamp()-make_interval(mins=>$4)
    FROM customer_attribution_source_checks WHERE id=$1`, [f.check!.id, id, job, minutes]);
  return { id };
}

it("после 15 минут ожидание останавливается без запроса к площадке", async () => {
  const f = await fixture(), expired = await historicalCheck(f, 16), api = provider(f);
  expect(await new CustomerAttributionSourceWorker(pool, config, api).run(await f.claim(expired.id))).toBe(true);
  expect(api).not.toHaveBeenCalled();
  expect(await f.service.read(f.owner, f.business, expired.id)).toMatchObject({ state: "attention", current: false, historicalOutcome: null });
  expect((await pool.query("SELECT count(*) FROM customer_attribution_source_reads WHERE check_id=$1", [expired.id])).rows[0].count).toBe("0");
});

it("часовая свежесть требует нового неизменяемого поколения", async () => {
  const f = await fixture(), old = await historicalCheck(f, 61);
  expect(await f.service.read(f.owner, f.business, old.id)).toMatchObject({ state: "stale", current: false });
  const next = await f.service.prepare(f.owner, f.business, f.prepared.id);
  expect(next.id).not.toBe(old.id); expect(next.id).not.toBe(f.check!.id);
  expect((await pool.query("SELECT generation FROM customer_attribution_source_checks WHERE id=$1", [next.id])).rows[0].generation).toBe(3);
  expect((await pool.query("SELECT count(*) FROM customer_projection_attempts WHERE projection_id=$1", [f.prepared.id])).rows[0].count).toBe("1");
});

it("остановка процесса до первого GET не создаёт положительного результата", async () => {
  const f = await fixture(), stop = new AbortController(), api = provider(f); stop.abort();
  expect(await new CustomerAttributionSourceWorker(pool, config, api, { signal: stop.signal }).run(await f.claim())).toBe(false);
  expect(api).not.toHaveBeenCalled();
  expect((await f.service.read(f.owner, f.business, f.check!.id)).current).toBe(false);
});

it("повреждённое разрешение не занимает первый слот очереди бесконечно", async () => {
  const [bad, good] = [await fixture(false), await fixture(false)].sort((a, b) => a.prepared.id.localeCompare(b.prepared.id));
  await pool.query("UPDATE metrika_connections SET tokens_envelope='invalid-envelope' WHERE business_id=$1", [bad!.business]);
  const scheduler = new CustomerAttributionSourceChecks(pool, key);
  expect(await scheduler.schedule(1)).toBe(0);
  expect(await scheduler.schedule(1)).toBe(1);
  expect((await pool.query("SELECT input_id FROM customer_attribution_source_checks WHERE owner_id=ANY($1::text[])", [[bad!.owner, good!.owner]])).rows).toEqual([{ input_id: good!.prepared.inputId }]);
});

it("планировщик и обычный цикл фонового процесса выполняют новую задачу", async () => {
  const f = await fixture(false); await f.service.schedule(4);
  const check = (await pool.query<{ id: string }>("SELECT id FROM customer_attribution_source_checks WHERE input_id=$1", [f.prepared.inputId])).rows[0]!;
  const stop = new AbortController(), api = provider(f); let reads = 0;
  const timeout = setTimeout(() => stop.abort(), 15000);
  try {
    await runWorker(pool, null, api, { metrikaConfig: config, signal: stop.signal, heartbeatEveryMs: 20,
      heartbeat: async () => { if ((await f.service.read(f.owner, f.business, check.id)).current) stop.abort(); }, log: () => { reads++; } });
  } finally { clearTimeout(timeout); }
  expect(reads).toBeGreaterThan(0); expect(api).toHaveBeenCalledTimes(2);
  expect(await f.service.read(f.owner, f.business, check.id)).toMatchObject({ state: "verified", current: true });
});
