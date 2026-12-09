import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { LeadCollection } from "../src/server/analytics/lead-collection";
import { leadCollectionFixture } from "./helpers/lead-collection-fixture";

const owners: string[] = [], key = Buffer.alloc(32, 21).toString("base64");
let pool: Pool, service: LeadCollection;
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? ""); service = new LeadCollection(pool, key, "http://127.0.0.1:3100");
});
afterAll(async () => { if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); } });
async function fixture() {
  const f = await leadCollectionFixture(pool, owners), source = await service.configure(f.owner, { action: "enable", businessId: f.business, operationId: randomUUID(), testMode: true });
  const installation = await service.installation(f.owner, f.business, source.id);
  const data = { externalId: randomUUID(), occurredAt: "2026-11-29T10:00:00.000Z" };
  return { ...f, source, installation, data };
}
it("два параллельных приёма одного UUID дают ровно один признак первого приёма", async () => {
  const f = await fixture(), flags: boolean[] = [];
  const send = () => service.accept(f.source.id, f.installation.publicKey, f.origin, f.data, first => { flags.push(first); });
  const results = await Promise.all([send(), send()]); expect(results[0]).toEqual(results[1]); expect(flags.sort()).toEqual([false, true]);
  expect((await pool.query("SELECT day_count FROM lead_collection_limits WHERE business_id=$1", [f.business])).rows[0].day_count).toBe(1);
});
it("уведомление выдаётся после успешного commit, запись видна другому соединению", async () => {
  const f = await fixture(); let firstValue: boolean | undefined;
  await service.accept(f.source.id, f.installation.publicKey, f.origin, f.data, first => { firstValue = first; });
  expect(firstValue).toBe(true);
  expect((await pool.query("SELECT count(*) FROM customer_ledger_leads WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("1");
  const flags: boolean[] = []; await service.accept(f.source.id, f.installation.publicKey, f.origin, f.data, first => flags.push(first)); expect(flags).toEqual([false]);
});
it("конфликт тела не выдаёт нового признака и не меняет счётчик", async () => {
  const f = await fixture(); await service.accept(f.source.id, f.installation.publicKey, f.origin, f.data);
  const flags: boolean[] = [];
  await expect(service.accept(f.source.id, f.installation.publicKey, f.origin, { ...f.data, clientId: "123" }, first => flags.push(first))).rejects.toMatchObject({ status: 409 });
  expect(flags).toEqual([]); expect((await pool.query("SELECT window_count FROM lead_collection_limits WHERE business_id=$1", [f.business])).rows[0].window_count).toBe(1);
});
it("неверный ключ и отключённый источник не уведомляют о первом приёме", async () => {
  const f = await fixture(), flags: boolean[] = [];
  await expect(service.accept(f.source.id, "x".repeat(43), f.origin, f.data, first => flags.push(first))).rejects.toMatchObject({ status: 403 });
  await service.configure(f.owner, { action: "disable", businessId: f.business, sourceId: f.source.id, operationId: randomUUID() });
  await expect(service.accept(f.source.id, f.installation.publicKey, f.origin, f.data, first => flags.push(first))).rejects.toThrow(); expect(flags).toEqual([]);
});
it("отложенная ошибка в commit отменяет заявку и лимит, уведомление не вызывается", async () => {
  const f = await fixture(), suffix = randomUUID().replaceAll("-", ""), name = `receipt_commit_${suffix}`, flags: boolean[] = [];
  try {
    await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'receipt commit fixture'; END $$`);
    await pool.query(`CREATE CONSTRAINT TRIGGER ${name} AFTER INSERT ON customer_ledger_leads DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.owner_id='${f.owner}') EXECUTE FUNCTION ${name}()`);
    await expect(service.accept(f.source.id, f.installation.publicKey, f.origin, f.data, first => flags.push(first))).rejects.toThrow("receipt commit fixture");
    expect(flags).toEqual([]);
    expect((await pool.query("SELECT count(*) FROM customer_ledger_leads WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("0");
    expect((await pool.query("SELECT count(*) FROM lead_collection_limits WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("0");
  } finally { await pool.query(`DROP TRIGGER IF EXISTS ${name} ON customer_ledger_leads`); await pool.query(`DROP FUNCTION IF EXISTS ${name}()`); }
  await service.accept(f.source.id, f.installation.publicKey, f.origin, f.data, first => flags.push(first)); expect(flags).toEqual([true]);
});
