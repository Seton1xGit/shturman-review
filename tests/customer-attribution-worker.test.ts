import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { CustomerAttribution } from "../src/server/analytics/customer-attribution";
import { CustomerAttributionWorker } from "../src/server/analytics/customer-attribution-worker";
import { runWorker } from "../src/server/jobs/worker-loop";
import type { Job } from "../src/server/jobs/store";
import { projectionStatusFixture } from "./helpers/projection-status-fixture";

const key = Buffer.alloc(32, 32).toString("base64"), owners: string[] = [], config = { clientId: "fixture", clientSecret: "fixture", encryptionKey: key };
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
  const check = await service.prepare(f.owner, f.business, sent.prepared.id);
  const claim = async () => (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [check.jobId, randomUUID()])).rows[0]!;
  const saved = (await pool.query("SELECT i.comment,a.permitted_at FROM customer_projection_inputs i JOIN customer_projection_attempts a ON a.input_id=i.id WHERE a.id=$1", [sent.attemptId])).rows[0];
  const response = { id: "9007199254740993", create_time: (saved.permitted_at as Date).toISOString(), source_quantity: 1, line_quantity: 1, comment: saved.comment, type: "BASIC", client_id_type: "CLIENT_ID", status: "PROCESSED" };
  return { ...f, ...sent, check, claim, service, response };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function provider(f: Fixture, options: { status?: string; badComment?: boolean; quota?: boolean; afterGoals?: () => Promise<void>; beforeResponse?: () => void } = {}) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input)); expect(url.origin).toBe("https://api-metrika.yandex.net"); expect(init?.method).toBe("GET"); expect(init?.signal).toBeInstanceOf(AbortSignal);
    if (url.pathname === "/management/v1/counter/81") return Response.json({ counter: { id: 81, code: "fixture-counter-code", name: "Fixture", site: f.origin, status: "Active", permission: "edit", time_zone_name: "Europe/Moscow" } });
    if (url.pathname.endsWith("/goals")) { await options.afterGoals?.(); return Response.json({ goals: [{ id: 103, name: "Первый оплаченный новый клиент — Штурман", type: "action", conditions: [{ type: "exact", url: `shturman_first_paid_${f.business.replaceAll("-", "")}` }] }] }); }
    if (url.pathname === "/management/v1/counter/81/offline_conversions/uploading/9007199254740993") {
      if (options.quota) return Response.json({ errors: [] }, { status: 429, headers: { "Retry-After": "90" } });
      options.beforeResponse?.(); return Response.json({ uploading: { ...f.response, status: options.status ?? "PROCESSED", ...(options.badComment ? { comment: "foreign" } : {}) } });
    }
    throw Error("Unexpected receipt request");
  });
}

it("читает ровно собственную загрузку после проверки счётчика/цели и не делает POST", async () => {
  const f = await fixture(), api = provider(f);
  expect(await new CustomerAttributionWorker(pool, config, api).run(await f.claim())).toBe(true);
  expect(api).toHaveBeenCalledTimes(3);
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "processed", period: { kind: "candidate" } });
});

it("семь промежуточных стадий не исчерпывают число сетевых ошибок", async () => {
  const f = await fixture(), api = provider(f, { status: "MATCHED" }), worker = new CustomerAttributionWorker(pool, config, api);
  for (let turn = 0; turn < 7; turn++) {
    expect(await worker.run(await f.claim())).toBe(false);
    const row = (await pool.query("SELECT state,attempts,extract(epoch FROM run_after-clock_timestamp())::float8 AS delay FROM jobs WHERE id=$1", [f.check.jobId])).rows[0];
    expect(row).toMatchObject({ state: "pending", attempts: 0 }); expect(row.delay).toBeGreaterThan(55);
  }
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "waiting", period: null });
});

it("чужой comment не считается успешным ожиданием и расходует попытку ошибки", async () => {
  const f = await fixture(), api = provider(f, { badComment: true });
  expect(await new CustomerAttributionWorker(pool, config, api).run(await f.claim())).toBe(false);
  expect((await pool.query("SELECT state,attempts FROM jobs WHERE id=$1", [f.check.jobId])).rows[0]).toMatchObject({ state: "pending", attempts: 1 });
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "waiting", period: null });
});

it("соблюдает Retry-After квоты и сохраняет неизвестный результат чтения", async () => {
  const f = await fixture(), api = provider(f, { quota: true });
  expect(await new CustomerAttributionWorker(pool, config, api).run(await f.claim())).toBe(false);
  const row = (await pool.query("SELECT extract(epoch FROM run_after-clock_timestamp())::float8 AS delay FROM jobs WHERE id=$1", [f.check.jobId])).rows[0];
  expect(row.delay).toBeGreaterThan(80);
  expect((await pool.query("SELECT kind FROM customer_attribution_receipts WHERE check_id=$1", [f.check.id])).rows).toEqual([{ kind: "unknown" }]);
});

it("отзыв подключения при чтении цели не разрешает следующий запрос загрузки", async () => {
  const f = await fixture(), api = provider(f, { afterGoals: async () => { await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1", [f.business]); } });
  expect(await new CustomerAttributionWorker(pool, config, api).run(await f.claim())).toBe(false);
  expect(api).toHaveBeenCalledTimes(2);
  expect((await pool.query("SELECT count(*) FROM customer_attribution_reads WHERE check_id=$1", [f.check.id])).rows[0].count).toBe("0");
});

it("остановка сохраняет поздний ответ без публикации, новый исполнитель закрепляет сохранённый факт", async () => {
  const f = await fixture(), controller = new AbortController(), api = provider(f, { beforeResponse: () => controller.abort() });
  expect(await new CustomerAttributionWorker(pool, config, api, { signal: controller.signal }).run(await f.claim())).toBe(false);
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "waiting", period: null });
  const noNetwork = vi.fn<typeof fetch>(async () => { throw Error("A stored receipt needs no new request"); });
  expect(await new CustomerAttributionWorker(pool, config, noNetwork).run(await f.claim())).toBe(true);
  expect(noNetwork).not.toHaveBeenCalled(); expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "processed" });
});

it("ограниченный автоматический поиск восстанавливает пропущенную подготовку без копий", async () => {
  const f = await projectionStatusFixture(pool, owners, key); await f.uploaded(); const service = new CustomerAttribution(pool, key);
  await Promise.all([service.schedule(4), service.schedule(4)]);
  expect((await pool.query("SELECT count(*) FROM customer_attribution_checks WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("1");
  expect((await pool.query("SELECT count(*) FROM jobs WHERE owner_id=$1 AND kind='customer_attribution'", [f.owner])).rows[0].count).toBe("1");
});

it("общая очередь выполняет отдельную ветку проверки обработки без Директа", async () => {
  const f = await fixture(), controller = new AbortController(), api = provider(f);
  await runWorker(pool, null, api, { metrikaConfig: config, signal: controller.signal, heartbeat: async () => {}, log: message => { if (message.includes("Проверка обработки оплаты завершена")) controller.abort(); } });
  expect((await pool.query("SELECT state FROM jobs WHERE id=$1", [f.check.jobId])).rows[0].state).toBe("succeeded");
  expect(await f.service.read(f.owner, f.business, f.check.id)).toMatchObject({ state: "processed" });
});
