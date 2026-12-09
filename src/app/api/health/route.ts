import { getPool } from "../../../server/db";
import { readdir } from "node:fs/promises";

export const dynamic = "force-dynamic";
export async function GET() {
  try {
    const names = (await readdir("db/migrations")).filter(name => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
    if (!names.length) throw new Error("Не найден список изменений базы");
    const migration = await getPool().query<{ applied: number }>("SELECT count(*)::int applied FROM schema_migrations WHERE name=ANY($1::text[])", [names]);
    if (migration.rows[0]?.applied !== names.length) throw new Error("Структура базы ещё не готова");
    return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
  } catch { return Response.json({ status: "unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } }); }
}
