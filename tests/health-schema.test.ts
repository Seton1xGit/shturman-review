import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

let pool: Pool, applicationPool: Pool | undefined, schema: string, names: string[];
beforeAll(async () => {
  names = (await readdir("db/migrations")).filter(name => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
  expect(names.length).toBeGreaterThan(0);
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Own test database required");
  pool = new Pool({ connectionString: url, max: 2 });
});
beforeEach(async () => {
  schema = `health_${randomUUID().replaceAll("-", "")}`;
  await pool.query(`CREATE SCHEMA ${schema}`);
  await pool.query(`CREATE TABLE ${schema}.schema_migrations(name text PRIMARY KEY,checksum text NOT NULL)`);
  await pool.query(`INSERT INTO ${schema}.schema_migrations SELECT name,'fixture' FROM unnest($1::text[]) AS name`, [names.slice(0, -1)]);
  const url = new URL(process.env.TEST_DATABASE_URL!); url.searchParams.set("options", `-csearch_path=${schema}`);
  vi.stubEnv("DATABASE_URL", url.toString());
  applicationPool = (await import("../src/server/db")).getPool();
});
afterEach(async () => {
  await applicationPool?.end(); applicationPool = undefined;
  delete (globalThis as typeof globalThis & { shturmanPool?: Pool }).shturmanPool;
  await pool.query(`DROP SCHEMA ${schema} CASCADE`); vi.unstubAllEnvs(); vi.resetModules();
});
afterAll(async () => { await pool?.end(); });

it("does not report healthy while the automatic-control migration is still missing", async () => {
  const response = await (await import("../src/app/api/health/route")).GET();
  expect(response.status).toBe(503); expect(await response.json()).toEqual({ status: "unavailable" });
});
it("becomes healthy after the required migration and never caches that result", async () => {
  await pool.query(`INSERT INTO ${schema}.schema_migrations VALUES($1,'latest')`, [names.at(-1)!]);
  const response = await (await import("../src/app/api/health/route")).GET();
  expect(response.status).toBe(200); expect(await response.json()).toEqual({ status: "ok" });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
});
it("rejects a missing earlier migration even when the last one is present", async () => {
  await pool.query(`INSERT INTO ${schema}.schema_migrations VALUES($1,\'latest\')`, [names.at(-1)!]);
  await pool.query(`DELETE FROM ${schema}.schema_migrations WHERE name=$1`, [names[0]!]);
  const response = await (await import("../src/app/api/health/route")).GET();
  expect(response.status).toBe(503); expect(await response.json()).toEqual({ status: "unavailable" });
});
it("fails closed when its database schema cannot be read", async () => {
  await pool.query(`DROP TABLE ${schema}.schema_migrations`);
  const response = await (await import("../src/app/api/health/route")).GET();
  expect(response.status).toBe(503); expect(await response.json()).toEqual({ status: "unavailable" });
});
