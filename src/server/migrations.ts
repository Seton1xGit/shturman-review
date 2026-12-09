import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { getMigrations } from "better-auth/db/migration";
import type { Pool } from "pg";

export async function migrate(pool: Pool, secret: string, directory = resolve("db/migrations")): Promise<void> {
  if (secret.length < 32) throw new Error("Для миграции требуется ключ приложения");
  const lock = await pool.connect();
  try {
    // Session lock serializes both auth and domain migrations, including multiple processes.
    await lock.query("SELECT pg_advisory_lock(7019172026)");
    const auth = await getMigrations({ database: pool, secret });
    await auth.runMigrations();
    await lock.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    const files = (await readdir(directory)).filter(name => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
    for (const name of files) {
      const sql = await readFile(resolve(directory, name), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const existing = await lock.query<{ checksum: string }>("SELECT checksum FROM schema_migrations WHERE name=$1", [name]);
      if (existing.rows[0]) {
        if (existing.rows[0].checksum !== checksum) throw new Error(`Изменена применённая миграция ${name}`);
        continue;
      }
      await lock.query("BEGIN");
      try {
        await lock.query(sql);
        await lock.query("INSERT INTO schema_migrations(name,checksum) VALUES($1,$2)", [name, checksum]);
        await lock.query("COMMIT");
      } catch (error) { await lock.query("ROLLBACK"); throw error; }
    }
  } finally {
    await lock.query("SELECT pg_advisory_unlock(7019172026)").finally(() => lock.release());
  }
}
