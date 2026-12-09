import { Pool } from "pg";

/** Dedicated process pool: PostgreSQL cancels work before the client's transport timeout. */
export function createWorkerPool(source: Pool): Pool {
  return new Pool({ ...source.options, connectionTimeoutMillis: 5000,
    lock_timeout: 5000, statement_timeout: 15000, query_timeout: 20000 });
}
