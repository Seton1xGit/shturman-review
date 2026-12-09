import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createWorkerPool } from "../src/server/jobs/worker-pool";

let source: Pool, bounded: Pool;
beforeAll(() => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate test database required");
  source = new Pool({ connectionString: database, max: 2 }); bounded = createWorkerPool(source);
});
afterAll(async () => { await bounded?.end(); await source?.end(); });

it("сохраняет отдельную базу и задаёт ограничения на сервере PostgreSQL", async () => {
  const result = (await bounded.query("SELECT current_database() name,current_setting('statement_timeout') statement,current_setting('lock_timeout') lock")).rows[0];
  expect(result.name).toBe(new URL(process.env.TEST_DATABASE_URL!).pathname.slice(1));
  expect(result.statement).toBe("15s"); expect(result.lock).toBe("5s");
});

it("база действительно прерывает ожидание чужой блокировки", async () => {
  const holder = await source.connect();
  const lockId = BigInt("0x" + randomBytes(7).toString("hex")).toString();
  try {
    await holder.query("SELECT pg_advisory_lock($1)", [lockId]);
    await expect(bounded.query("SELECT pg_advisory_lock($1)", [lockId])).rejects.toMatchObject({ code: "55P03" });
  } finally { await holder.query("SELECT pg_advisory_unlock($1)", [lockId]); holder.release(); }
});

it("база прерывает долгий запрос, после чего соединение пригодно для следующего", async () => {
  await expect(bounded.query("SELECT pg_sleep(30)")).rejects.toMatchObject({ code: "57014" });
  expect((await bounded.query("SELECT 1 alive")).rows[0].alive).toBe(1);
});
