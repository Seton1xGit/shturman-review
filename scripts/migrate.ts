import { getPool } from "../src/server/db";
import { migrate } from "../src/server/migrations";

const pool = getPool();
try {
  await migrate(pool, process.env.AUTH_SECRET ?? "");
  console.log("Структура базы обновлена");
} finally { await pool.end(); }
