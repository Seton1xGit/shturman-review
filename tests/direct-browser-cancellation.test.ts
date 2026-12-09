import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { DirectBrowserConnections } from "../src/server/connections/direct-browser";

let pool: Pool;
const owners: string[] = [], key = Buffer.alloc(32, 91).toString("base64");
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 4 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterAll(async () => { if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); } });
async function fixture() {
  const owner = randomUUID(), attempt = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'12345','fixture-owner','RUB','CLIENT','connected','fake-envelope',now())", [owner, randomUUID()]);
  const store = new DirectBrowserConnections(pool, key);
  await store.begin(owner, attempt, "direct-browser-v1");
  return { owner, attempt, store };
}
it("отмена запоздалой попытки не отзывает новую", async () => {
  const f = await fixture(), next = randomUUID();
  await f.store.begin(f.owner, next, "direct-browser-v1");
  await f.store.revokeAttempt(f.owner, f.attempt);
  expect((await f.store.state(f.owner)).current?.id).toBe(next);
  expect((await pool.query("SELECT status FROM direct_browser_connections WHERE id=$1", [f.attempt])).rows[0].status).toBe("revoked");
});
it("после удаления доступа Директа своя попытка всё равно отзывается", async () => {
  const f = await fixture();
  await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]);
  await expect(f.store.revokeAttempt(f.owner, f.attempt)).resolves.toMatchObject({ id: f.attempt, status: "revoked" });
  expect((await f.store.state(f.owner)).current).toBeNull();
});
it("чужая попытка не отзывается и не создаёт историю", async () => {
  const f = await fixture(), other = await fixture();
  const before = (await pool.query("SELECT count(*) FROM audit_events WHERE owner_id=$1", [f.owner])).rows;
  await expect(other.store.revokeAttempt(other.owner, f.attempt)).rejects.toMatchObject({ status: 404 });
  expect((await f.store.state(f.owner)).current?.id).toBe(f.attempt);
  expect((await pool.query("SELECT count(*) FROM audit_events WHERE owner_id=$1", [f.owner])).rows).toEqual(before);
});
it("повтор отмены не дублирует историю", async () => {
  const f = await fixture(); await f.store.revokeAttempt(f.owner, f.attempt);
  const before = (await pool.query("SELECT count(*) FROM audit_events WHERE owner_id=$1", [f.owner])).rows;
  await f.store.revokeAttempt(f.owner, f.attempt);
  expect((await pool.query("SELECT count(*) FROM audit_events WHERE owner_id=$1", [f.owner])).rows).toEqual(before);
});
