import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { beforeAll, afterAll, expect, it } from "vitest";
import { CustomerLedger } from "../src/server/analytics/customer-ledger";
import { migrate } from "../src/server/migrations";
import { leadCollectionFixture } from "./helpers/lead-collection-fixture";

const owners: string[] = [], key = Buffer.alloc(32, 21).toString("base64"); let pool: Pool, ledger: CustomerLedger;
beforeAll(async () => { const url = process.env.TEST_DATABASE_URL; if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required"); pool = new Pool({ connectionString: url }); await migrate(pool, process.env.AUTH_SECRET ?? ""); ledger = new CustomerLedger(pool, key); });
afterAll(async () => { if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); } });
async function fixture(testMode = true) {
  const f = await leadCollectionFixture(pool, owners); const lead = await ledger.receive(f.owner, f.business, { operationId: randomUUID(), externalId: randomUUID(), occurredAt: "2026-11-29T10:00:00.000Z", testMode });
  const paid = await ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: 1, paidAt: "2026-11-29T11:00:00.000Z", customer: { reference: "клиент-17" } }); return { ...f, person: paid.customerId! };
}
it("связанный номер расшифровывается только своему владельцу и без повторов", async () => {
  const f = await fixture(); expect(await ledger.references(f.owner, f.business, true, [f.person, f.person])).toEqual([{ id: f.person, reference: "клиент-17" }]);
});
it("чужой владелец, бизнес или режим не раскрывают номер", async () => {
  const a = await fixture(), b = await fixture();
  await expect(ledger.references(b.owner, a.business, true, [a.person])).rejects.toMatchObject({ status: 404 });
  await expect(ledger.references(b.owner, b.business, true, [a.person])).rejects.toMatchObject({ status: 404 });
  await expect(ledger.references(a.owner, a.business, false, [a.person])).rejects.toMatchObject({ status: 404 });
});
it("пустой список всё равно проверяет владельца, неизвестный номер и большой запрос отвергаются", async () => {
  const f = await fixture(); expect(await ledger.references(f.owner, f.business, true, [])).toEqual([]);
  await expect(ledger.references(randomUUID(), f.business, true, [])).rejects.toMatchObject({ status: 404 });
  await expect(ledger.references(f.owner, f.business, true, [randomUUID()])).rejects.toMatchObject({ status: 404 });
  await expect(ledger.references(f.owner, f.business, true, Array.from({ length: 202 }, () => randomUUID()))).rejects.toThrow();
});
