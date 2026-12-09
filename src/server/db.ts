import { Pool, type PoolClient } from "pg";

const globalDb = globalThis as typeof globalThis & { shturmanPool?: Pool };

export function getPool(): Pool {
  if (!process.env.DATABASE_URL) throw new Error("Не настроено подключение к базе");
  globalDb.shturmanPool ??= new Pool({ connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 });
  return globalDb.shturmanPool;
}

export async function transaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await action(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}
