import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { migrate } from "../src/server/migrations";
import { createBusiness, createBudget, ownerOverview, reserveBudget } from "../src/server/businesses/store";
import { claimJob, failJob, finishBudgetReview } from "../src/server/jobs/store";

const ownerA = randomUUID();
const ownerB = randomUUID();
let pool: Pool;
const business = (id = randomUUID()) => ({ id, name: "Тестовый салон", services: "Маникюр и уход", city: "Екатеринбург", website: "https://example.test", offer: "Запись на свободное время" });
const budget = (amountRubles = "100.00", id = randomUUID()) => ({ id, amountRubles, startsOn: "2030-01-01", endsOn: "2030-01-07" });

beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test")) throw new Error("Для полного запуска тестов нужна отдельная TEST_DATABASE_URL с именем базы, оканчивающимся на _test");
  if (connectionString === process.env.DATABASE_URL) throw new Error("Тестовая и рабочая базы должны различаться");
  pool = new Pool({ connectionString, max: 5, connectionTimeoutMillis: 5000 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,false,now(),now()),($4,$5,$6,false,now(),now())', [ownerA, "Test A", `${ownerA}@example.test`, ownerB, "Test B", `${ownerB}@example.test`]);
}, 60000);

afterAll(async () => {
  if (pool) {
    await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[ownerA, ownerB]]);
    await pool.end();
  }
});

describe("Настоящая PostgreSQL: владельцы, деньги и восстановление заданий", () => {
  it("миграции можно повторить без повторного создания таблиц", async () => {
    await migrate(pool, process.env.AUTH_SECRET ?? "");
    const expected = (await readdir("db/migrations")).filter(name => name.endsWith(".sql")).sort();
    const result = await pool.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name");
    expect(result.rows.map(row => row.name)).toEqual(expected);
  });

  it("повтор сохранения бизнеса не создаёт дубли и историю дважды", async () => {
    const data = business();
    await createBusiness(pool, ownerA, data);
    await createBusiness(pool, ownerA, data);
    const count = await pool.query("SELECT count(*)::integer count FROM audit_events WHERE owner_id=$1 AND event_key=$2", [ownerA, `business:${data.id}`]);
    expect(count.rows[0].count).toBe(1);
    await expect(createBusiness(pool, ownerA, { ...data, name: "Другие данные" })).rejects.toThrow("других данных");
  });

  it("другой владелец не видит и не изменяет чужой бизнес", async () => {
    const data = business();
    await createBusiness(pool, ownerA, data);
    expect((await ownerOverview(pool, ownerB)).businesses).toHaveLength(0);
    await expect(createBudget(pool, ownerB, data.id, budget())).rejects.toMatchObject({ status: 404 });
    await expect(createBusiness(pool, ownerB, data)).rejects.toMatchObject({ status: 409 });
  });

  it("повтор сохранения бюджета не дублирует фоновое задание", async () => {
    const data = business(); const plan = budget();
    await createBusiness(pool, ownerA, data);
    await createBudget(pool, ownerA, data.id, plan);
    await createBudget(pool, ownerA, data.id, plan);
    const jobs = await pool.query("SELECT count(*)::integer count FROM jobs WHERE owner_id=$1 AND dedupe_key=$2", [ownerA, `budget:${plan.id}`]);
    expect(jobs.rows[0].count).toBe(1);
    await expect(createBudget(pool, ownerA, data.id, { ...plan, amountRubles: "200" })).rejects.toMatchObject({ status: 409 });
  });

  it("параллельные резервы не могут занять один остаток дважды", async () => {
    const data = business(); const plan = budget();
    await createBusiness(pool, ownerA, data);
    await createBudget(pool, ownerA, data.id, plan);
    const results = await Promise.allSettled([
      reserveBudget(pool, ownerA, plan.id, randomUUID(), 7000n),
      reserveBudget(pool, ownerA, plan.id, randomUUID(), 7000n),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    const saved = await pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [plan.id]);
    expect(saved.rows[0].reserved_kopecks).toBe("7000");
  });

  it("повтор после потери ответа не резервирует сумму снова", async () => {
    const data = business(); const plan = budget(); const reservation = randomUUID();
    await createBusiness(pool, ownerA, data);
    await createBudget(pool, ownerA, data.id, plan);
    await reserveBudget(pool, ownerA, plan.id, reservation, 2000n);
    await reserveBudget(pool, ownerA, plan.id, reservation, 2000n);
    await expect(reserveBudget(pool, ownerB, plan.id, randomUUID(), 1n)).rejects.toMatchObject({ status: 404 });
    const saved = await pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [plan.id]);
    expect(saved.rows[0].reserved_kopecks).toBe("2000");
  });

  it("ограничение базы запрещает перерасход даже при обходе кода", async () => {
    const data = business(); const plan = budget();
    await createBusiness(pool, ownerA, data);
    await createBudget(pool, ownerA, data.id, plan);
    await expect(pool.query("UPDATE budget_plans SET reserved_kopecks=10001 WHERE id=$1", [plan.id])).rejects.toMatchObject({ code: "23514" });
  });

  it("два процесса не получают одно и то же задание одновременно", async () => {
    const [first, second] = await Promise.all([claimJob(pool), claimJob(pool)]);
    expect(first).not.toBeNull(); expect(second).not.toBeNull();
    expect(first?.id).not.toBe(second?.id);
  });

  it("после истечения срока старый исполнитель не может завершить чужую попытку", async () => {
    const job = await claimJob(pool);
    expect(job).not.toBeNull();
    if (!job) throw new Error("Нет задания для проверки");
    await pool.query("UPDATE jobs SET lease_until=now()-interval '1 second',run_after=now()-interval '1 day' WHERE id=$1", [job.id]);
    const replacement = await claimJob(pool);
    expect(replacement?.id).toBe(job.id);
    expect(replacement?.lease_token).not.toBe(job.lease_token);
    expect(await finishBudgetReview(pool, job)).toBe(false);
    if (!replacement) throw new Error("Задание не восстановлено");
    expect(await finishBudgetReview(pool, replacement)).toBe(true);
    expect(await finishBudgetReview(pool, replacement)).toBe(false);
    const audit = await pool.query("SELECT count(*)::integer count FROM audit_events WHERE owner_id=$1 AND event_key=$2", [job.owner_id, `job:${job.id}`]);
    expect(audit.rows[0].count).toBe(1);
  });

  it("неудачная проверка получает задержку и ограниченное число повторов", async () => {
    const data = business(); const plan = budget();
    await createBusiness(pool, ownerA, data);
    await createBudget(pool, ownerA, data.id, plan);
    await pool.query("UPDATE jobs SET run_after=now()-interval '1 day',max_attempts=2 WHERE dedupe_key=$1 AND owner_id=$2", [`budget:${plan.id}`, ownerA]);
    const first = await claimJob(pool);
    expect(first).not.toBeNull();
    if (!first) throw new Error("Нет задания для проверки");
    expect(first.payload).toEqual({ planId: plan.id });
    expect(await failJob(pool, first)).toBe(true);
    const delayed = await pool.query("SELECT state,run_after>now() delayed FROM jobs WHERE id=$1", [first.id]);
    expect(delayed.rows[0]).toEqual({ state: "pending", delayed: true });
    await pool.query("UPDATE jobs SET run_after=now()-interval '1 day' WHERE id=$1", [first.id]);
    const second = await claimJob(pool);
    if (!second) throw new Error("Повтор не назначен");
    expect(second.id).toBe(first.id);
    expect(await failJob(pool, second)).toBe(true);
    const final = await pool.query("SELECT state,finished_at IS NOT NULL finished FROM jobs WHERE id=$1", [first.id]);
    expect(final.rows[0]).toEqual({ state: "failed", finished: true });
  });

  it("исчерпавшее попытки задание завершается после остановки исполнителя", async () => {
    const data = business(); const plan = budget();
    await createBusiness(pool, ownerA, data);
    await createBudget(pool, ownerA, data.id, plan);
    await pool.query("UPDATE jobs SET run_after=now()-interval '1 day',max_attempts=1 WHERE dedupe_key=$1 AND owner_id=$2", [`budget:${plan.id}`, ownerA]);
    const job = await claimJob(pool);
    if (!job) throw new Error("Нет задания для проверки");
    expect(job.payload).toEqual({ planId: plan.id });
    await pool.query("UPDATE jobs SET lease_until=now()-interval '1 second' WHERE id=$1", [job.id]);
    await claimJob(pool);
    expect(await finishBudgetReview(pool, job)).toBe(false);
    const final = await pool.query("SELECT state FROM jobs WHERE id=$1", [job.id]);
    expect(final.rows[0].state).toBe("failed");
  });
});
