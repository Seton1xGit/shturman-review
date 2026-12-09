import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { LeadCollection } from "../src/server/analytics/lead-collection";
import { CustomerLedger } from "../src/server/analytics/customer-ledger";
import { leadCollectionFixture } from "./helpers/lead-collection-fixture";

const key = Buffer.alloc(32, 21).toString("base64"), owners: string[] = [], appURL = "http://127.0.0.1:3100";
let pool: Pool, service: LeadCollection;
beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: database, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? ""); service = new LeadCollection(pool, key, appURL);
});
afterAll(async () => { if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); } });
const event = (extra: object = {}) => ({ externalId: randomUUID(), occurredAt: "2026-11-29T10:00:00.000Z", ...extra });
async function fixture(testMode = true) {
  const f = await leadCollectionFixture(pool, owners), operationId = randomUUID();
  const input = { action: "enable", operationId, businessId: f.business, testMode };
  const source = await service.configure(f.owner, input), installation = await service.installation(f.owner, f.business, source.id);
  const accept = (data: unknown = event(), publicKey = installation.publicKey, origin = f.origin) => service.accept(source.id, publicKey, origin, data);
  return { ...f, input, source, installation, accept };
}
describe("Приём заявок в настоящую PostgreSQL", () => {
  it("владелец получает привязанный источник и публичный ключ установки без OAuth", async () => {
    const f = await fixture(); expect(f.source).toMatchObject({ origin: f.origin, state: "active", testMode: true });
    expect(f.installation).toMatchObject({ sourceId: f.source.id, origin: f.origin, testMode: true, counterId: "81", eventName: f.eventName });
    expect(new URL(f.installation.endpoint).searchParams.get("source")).toBe(f.source.id);
    expect(JSON.stringify(f.installation)).not.toContain("fixture-envelope");
  });
  it("повтор enable не меняет источник или ключ; новый enable выключает прежний", async () => {
    const f = await fixture(); expect((await service.configure(f.owner, f.input)).id).toBe(f.source.id);
    const next = await service.configure(f.owner, { ...f.input, operationId: randomUUID() }); expect(next.id).not.toBe(f.source.id);
    await expect(f.accept()).rejects.toThrow();
    expect((await service.configure(f.owner, f.input)).state).toBe("disabled");
    expect((await service.get(f.owner, f.business, true))?.id).toBe(next.id);
  });
  it("публичный приём сохраняет только непроверенное сообщение, повтор не даёт второй заявки", async () => {
    const f = await fixture(), payload = event({ clientId: "18446744073709551615" });
    const [a, b] = await Promise.all([f.accept(payload), f.accept(payload)]); expect(a).toEqual(b);
    expect(a).toEqual({ accepted: true, externalId: payload.externalId, testMode: true, provenance: "website_reported" });
    const ledger = new CustomerLedger(pool, key);
    const rows = await ledger.list(f.owner, f.business, { testMode: true }); expect(rows.leads).toHaveLength(1); expect(rows.leads[0]).toMatchObject({ status: "new", attribution: "unknown" });
    expect((await pool.query("SELECT day_count FROM lead_collection_limits WHERE business_id=$1", [f.business])).rows[0].day_count).toBe(1);
  });
  it("чужой origin и неверный ключ не принимаются; оплата в теле отвергается", async () => {
    const f = await fixture(); await expect(f.accept(event(), "x".repeat(43))).rejects.toMatchObject({ status: 403 });
    await expect(f.accept(event(), f.installation.publicKey, "https://evil.example.test")).rejects.toMatchObject({ status: 403 });
    await expect(f.accept(event({ status: "paid" }))).rejects.toThrow();
    expect((await new CustomerLedger(pool, key).list(f.owner, f.business, { testMode: true })).leads).toHaveLength(0);
  });
  it("отключение запрещает даже повтор ранее принятого публичного UUID", async () => {
    const f = await fixture(), payload = event(); await f.accept(payload);
    const input = { action: "disable", operationId: randomUUID(), businessId: f.business, sourceId: f.source.id };
    expect((await service.configure(f.owner, input)).state).toBe("disabled");
    expect((await service.configure(f.owner, input)).state).toBe("disabled");
    await expect(f.accept(payload)).rejects.toThrow();
  });
  it("смена сайта, возврат прежнего адреса и замена разрешения не оживляют снимок", async () => {
    const f = await fixture(); await pool.query("UPDATE businesses SET website='https://other.example.test' WHERE id=$1", [f.business]);
    expect((await service.get(f.owner, f.business, true))?.state).toBe("stale"); await expect(f.accept()).rejects.toThrow();
    await pool.query("UPDATE businesses SET website=$2 WHERE id=$1", [f.business, f.origin]); await expect(f.accept()).rejects.toThrow();
    const next = await service.configure(f.owner, { ...f.input, operationId: randomUUID() }), installation = await service.installation(f.owner, f.business, next.id);
    await pool.query("UPDATE metrika_connections SET tokens_envelope='changed-envelope' WHERE business_id=$1", [f.business]);
    await expect(service.accept(next.id, installation.publicKey, f.origin, event())).rejects.toThrow();
  });
  it("истёкшее и отключённое подключение блокирует источник", async () => {
    const f = await fixture(); await pool.query("UPDATE metrika_connections SET token_expires_at=clock_timestamp()-interval '1 second' WHERE business_id=$1", [f.business]);
    await expect(f.accept()).rejects.toThrow();
    await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1", [f.business]);
    await expect(service.preflight(f.source.id, f.origin)).rejects.toThrow();
  });
  it("последнее место минутного лимита достаётся только одному конкурентному запросу", async () => {
    const f = await fixture(); await f.accept(); await pool.query("UPDATE lead_collection_limits SET window_count=119,window_start=date_trunc('minute',clock_timestamp())+interval '1 minute' WHERE business_id=$1", [f.business]);
    const results = await Promise.allSettled([f.accept(), f.accept()]); expect(results.filter(x => x.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(x => x.status === "rejected"); expect(rejected).toMatchObject({ reason: { status: 429 } });
    expect((await new CustomerLedger(pool, key).list(f.owner, f.business, { testMode: true })).leads).toHaveLength(2);
  });
  it("дневной лимит не расходуется повтором и не сбрасывается новым ключом", async () => {
    const f = await fixture(), payload = event(); await f.accept(payload);
    await pool.query("UPDATE lead_collection_limits SET day_count=500,day=(clock_timestamp() AT TIME ZONE 'Europe/Moscow')::date+1 WHERE business_id=$1", [f.business]);
    await f.accept(payload); await expect(f.accept()).rejects.toMatchObject({ status: 429 });
    const next = await service.configure(f.owner, { ...f.input, operationId: randomUUID() }), installation = await service.installation(f.owner, f.business, next.id);
    await expect(service.accept(next.id, installation.publicKey, f.origin, event())).rejects.toMatchObject({ status: 429 });
  });
  it("тест и настоящий режим независимы, публичное тело не выбирает режим", async () => {
    const f = await fixture(false), payload = event(); await f.accept(payload);
    expect((await new CustomerLedger(pool, key).list(f.owner, f.business, { testMode: false })).leads).toHaveLength(1);
    expect((await new CustomerLedger(pool, key).list(f.owner, f.business, { testMode: true })).leads).toHaveLength(0);
    await expect(f.accept(event({ testMode: true }))).rejects.toThrow();
  });
  it("новое окно и новый день разрешают приём после прежнего лимита", async () => {
    const f = await fixture(); await f.accept();
    await pool.query("UPDATE lead_collection_limits SET window_count=120,window_start=clock_timestamp()-interval '2 minutes',day=(clock_timestamp() AT TIME ZONE 'Europe/Moscow')::date-2,day_count=500 WHERE business_id=$1", [f.business]);
    await f.accept(); expect((await pool.query("SELECT window_count,day_count FROM lead_collection_limits WHERE business_id=$1", [f.business])).rows[0]).toEqual({ window_count: 1, day_count: 1 });
  });
  it("публичный повтор после оплаты не раскрывает состояние и номер человека", async () => {
    const f = await fixture(), payload = event(), original = await f.accept(payload), ledger = new CustomerLedger(pool, key);
    const lead = (await ledger.list(f.owner, f.business, { testMode: true })).leads[0]!;
    await ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt: "2026-11-29T11:00:00.000Z", customer: { reference: "private-person" } });
    expect(await f.accept(payload)).toEqual(original); expect(JSON.stringify(await f.accept(payload))).not.toContain("private-person");
  });
  it("один UUID заявки имеет независимое пространство в тестовом и настоящем режиме", async () => {
    const f = await fixture(), payload = event(); await f.accept(payload);
    const live = await service.configure(f.owner, { action: "enable", operationId: randomUUID(), businessId: f.business, testMode: false });
    const installation = await service.installation(f.owner, f.business, live.id);
    expect(await service.accept(live.id, installation.publicKey, f.origin, payload)).toMatchObject({ accepted: true, externalId: payload.externalId, testMode: false });
    const ledger = new CustomerLedger(pool, key);
    expect((await ledger.list(f.owner, f.business, { testMode: true })).leads).toHaveLength(1);
    expect((await ledger.list(f.owner, f.business, { testMode: false })).leads).toHaveLength(1);
  });
  it("ошибка сохранения заявки откатывает и лимит, источник и история неизменны", async () => {
    const f = await fixture(), payload = event(); await f.accept(payload);
    const before = (await pool.query("SELECT window_count,day_count FROM lead_collection_limits WHERE business_id=$1", [f.business])).rows[0];
    await expect(f.accept({ ...payload, clientId: "123" })).rejects.toThrow();
    expect((await pool.query("SELECT window_count,day_count FROM lead_collection_limits WHERE business_id=$1", [f.business])).rows[0]).toEqual(before);
  });
  it("чужой владелец не получает установку и не выключает источник; снимок SQL неизменен", async () => {
    const f = await fixture(), foreign = await fixture();
    await expect(service.installation(foreign.owner, f.business, f.source.id)).rejects.toThrow();
    await expect(service.configure(foreign.owner, { action: "disable", operationId: randomUUID(), businessId: foreign.business, sourceId: f.source.id })).rejects.toThrow();
    await expect(pool.query("UPDATE lead_collection_sources SET origin='https://evil.example.test' WHERE id=$1", [f.source.id])).rejects.toThrow();
  });
  it("занятая строка бизнеса не удерживает публичный приём бесконечно", async () => {
    const f = await fixture(), client = await pool.connect();
    try {
      await client.query("BEGIN"); await client.query("SELECT id FROM businesses WHERE id=$1 FOR UPDATE", [f.business]);
      await expect(f.accept()).rejects.toMatchObject({ status: 503 });
    } finally { await client.query("ROLLBACK"); client.release(); }
    expect((await new CustomerLedger(pool, key).list(f.owner, f.business, { testMode: true })).leads).toHaveLength(0);
  });
  it("не разрешает HTTP для настоящего источника и допускает localhost только как тест", async () => {
    const f = await leadCollectionFixture(pool, owners, "http://127.0.0.1:3215");
    await expect(service.configure(f.owner, { action: "enable", operationId: randomUUID(), businessId: f.business, testMode: false })).rejects.toThrow();
    expect((await service.configure(f.owner, { action: "enable", operationId: randomUUID(), businessId: f.business, testMode: true })).origin).toBe("http://127.0.0.1:3215");
  });
});
