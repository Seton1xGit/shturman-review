import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { CustomerLedger } from "../src/server/analytics/customer-ledger";
import { CustomerHistory } from "../src/server/analytics/customer-history";
import { leadCollectionFixture } from "./helpers/lead-collection-fixture";

let pool: Pool;
const owners: string[] = [], key = Buffer.alloc(32, 27).toString("base64");
const occurredAt = "2026-11-29T10:00:00.000Z", paidAt = "2026-11-29T11:00:00.123Z";
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: url, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
});
afterAll(async () => { if (pool) { for (const id of owners) await pool.query('DELETE FROM "user" WHERE id=$1', [id]); await pool.end(); } });
async function fixture(testMode = false) {
  const f = await leadCollectionFixture(pool, owners), ledger = new CustomerLedger(pool, key), history = new CustomerHistory(pool, key);
  const receive = () => ledger.receive(f.owner, f.business, { operationId: randomUUID(), externalId: randomUUID(), occurredAt, testMode });
  const pay = (lead: { id: string; revision: number }, time = paidAt, reference = "person-1") => ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt: time, customer: { reference } });
  const lead = await pay(await receive()), personId = lead.customerId!;
  const read = (extra: object = {}) => history.read(f.owner, f.business, { personId, testMode, ...extra });
  const command = (extra: object = {}) => ({ operationId: randomUUID(), personId, testMode, action: "set_history", classification: "new", expectedRevision: 0, expectedFirstPayment: { leadId: lead.id, paidAt }, ...extra });
  const change = (extra: object = {}) => history.change(f.owner, f.business, Object.fromEntries(Object.entries(command(extra)).filter(([, value]) => value !== undefined)));
  return { ...f, ledger, history, receive, pay, lead, personId, read, command, change, testMode };
}
describe("История клиента с настоящей первой оплатой", () => {
  it("не объявляет прежних людей новыми и не подменяет рекламную связь", async () => {
    const f = await fixture(), state = await f.read();
    expect(state.person).toMatchObject({ personId: f.personId, revision: 0, classification: "unknown", effectiveClassification: "unknown", applicability: "unknown", firstPayment: { leadId: f.lead.id, paidAt }, recordedFirstPayment: null, latestChangeId: null });
    expect(state.changes).toEqual([]);
    const before = await f.ledger.summary(f.owner, f.business, { startsOn: "2026-11-29", endsOn: "2026-11-29", testMode: false });
    await f.change();
    const after = await f.ledger.summary(f.owner, f.business, { startsOn: "2026-11-29", endsOn: "2026-11-29", testMode: false });
    expect(after).toMatchObject({ leads: before.leads, newPeople: before.newPeople, adAttributedCustomers: null, costPerCustomer: null });
    expect((await f.read()).person).toMatchObject({ revision: 1, classification: "new", effectiveClassification: "new", applicability: "confirmed" });
  });
  it.each(["new", "existing", "unknown"])("сохраняет явный выбор %s", async classification => {
    const f = await fixture(), saved = await f.change({ classification });
    expect(saved).toMatchObject({ classification, revision: 1, effectiveClassification: classification });
    const page = await f.read(); expect(page.person).toEqual(saved); expect(page.changes).toHaveLength(1);
    expect(page.changes[0]).toMatchObject({ revision: 1, before: { classification: "unknown", firstPayment: null }, after: { classification, firstPayment: { leadId: f.lead.id, paidAt } } });
  });
  it("повтор возвращает прежний результат даже после следующего изменения", async () => {
    const f = await fixture(), cmd = f.command(), first = await f.history.change(f.owner, f.business, cmd);
    await f.change({ expectedRevision: 1, classification: "existing" });
    expect(await f.history.change(f.owner, f.business, cmd)).toEqual(first);
    await expect(f.history.change(f.owner, f.business, { ...cmd, classification: "existing" })).rejects.toMatchObject({ status: 409 });
    expect((await f.read()).changes).toHaveLength(2);
  });
  it("одновременные команды не перезаписывают версии и повтор не плодит историю", async () => {
    const f = await fixture(), cmd = f.command(), results = await Promise.all([f.history.change(f.owner, f.business, cmd), f.history.change(f.owner, f.business, cmd)]);
    expect(results[0]).toEqual(results[1]);
    const race = await Promise.allSettled([f.change({ expectedRevision: 1, classification: "existing" }), f.change({ expectedRevision: 1, classification: "unknown" })]);
    expect(race.filter(x => x.status === "fulfilled")).toHaveLength(1); expect((await f.read()).changes).toHaveLength(2);
  });
  it("отказывает чужому владельцу, бизнесу, человеку и другому режиму", async () => {
    const a = await fixture(), b = await fixture(true);
    await expect(a.history.read(b.owner, a.business, { personId: a.personId, testMode: false })).rejects.toMatchObject({ status: 404 });
    await expect(a.history.read(a.owner, a.business, { personId: b.personId, testMode: false })).rejects.toMatchObject({ status: 404 });
    await expect(a.read({ testMode: true })).rejects.toMatchObject({ status: 404 });
    await expect(a.change({ personId: b.personId })).rejects.toMatchObject({ status: 404 });
    await expect(a.change({ testMode: true })).rejects.toMatchObject({ status: 404 });
    expect((await a.read()).changes).toEqual([]);
  });
  it("точное изменение первой оплаты делает подтверждение устаревшим и требует нового снимка", async () => {
    const f = await fixture(); await f.change();
    const updated = await f.pay(f.lead, "2026-11-29T11:00:00.124Z");
    expect((await f.read()).person).toMatchObject({ applicability: "stale", effectiveClassification: "unknown", classification: "new", firstPayment: { paidAt: "2026-11-29T11:00:00.124Z" } });
    await expect(f.change({ expectedRevision: 1, classification: "existing" })).rejects.toMatchObject({ status: 409 });
    expect(await f.change({ expectedRevision: 1, classification: "existing", expectedFirstPayment: { leadId: updated.id, paidAt: updated.paidAt } })).toMatchObject({ applicability: "confirmed", effectiveClassification: "existing" });
  });
  it("вторая оплата не меняет подтверждение; более ранняя поздно внесённая меняет", async () => {
    const f = await fixture(); await f.change();
    await f.pay(await f.receive(), "2026-11-29T12:00:00.000Z");
    expect((await f.read()).person.applicability).toBe("confirmed");
    const early = await f.pay(await f.receive(), "2026-11-29T10:30:00.000Z");
    expect((await f.read()).person).toMatchObject({ applicability: "stale", effectiveClassification: "unknown", firstPayment: { leadId: early.id } });
  });
  it("одинаковое время выбирает постоянный порядок по номеру заявки", async () => {
    const f = await fixture(), second = await f.pay(await f.receive());
    const chosen = [f.lead.id, second.id].sort()[0];
    expect((await f.read()).person.firstPayment?.leadId).toBe(chosen);
    await f.change({ expectedFirstPayment: { leadId: chosen, paidAt } });
    expect((await f.read()).person.applicability).toBe("confirmed");
  });
  it("снятая оплата не подтверждает клиента; возврат того же снимка восстанавливает применимость", async () => {
    const f = await fixture(); await f.change();
    const cleared = await f.ledger.change(f.owner, f.business, { action: "set_status", status: "lost", operationId: randomUUID(), leadId: f.lead.id, expectedRevision: f.lead.revision });
    expect((await f.read()).person).toMatchObject({ applicability: "no_payment", effectiveClassification: "unknown", firstPayment: null });
    await expect(f.change({ expectedRevision: 1, expectedFirstPayment: null, classification: "existing" })).rejects.toMatchObject({ status: 409 });
    await f.ledger.change(f.owner, f.business, { action: "undo", operationId: randomUUID(), leadId: cleared.id, expectedRevision: cleared.revision, changeId: cleared.latestChangeId });
    expect((await f.read()).person).toMatchObject({ applicability: "confirmed", effectiveClassification: "new" });
  });
  it("перенос оплаты к другому человеку не переносит его подтверждение", async () => {
    const f = await fixture(); await f.change();
    const moved = await f.pay(f.lead, paidAt, "person-2");
    expect((await f.read()).person.applicability).toBe("no_payment");
    expect((await f.history.read(f.owner, f.business, { personId: moved.customerId, testMode: false })).person).toMatchObject({ classification: "unknown", revision: 0 });
  });
  it("отменяет только последнее изменение без отмены оплаты и сохраняет старый снимок", async () => {
    const f = await fixture(), first = await f.change(), second = await f.change({ expectedRevision: 1, classification: "existing" });
    await expect(f.change({ action: "undo", classification: undefined, expectedRevision: 2, changeId: first.latestChangeId })).rejects.toMatchObject({ status: 409 });
    const cmd = f.command({ action: "undo", classification: undefined, expectedRevision: 2, changeId: second.latestChangeId });
    const undoCommand = Object.fromEntries(Object.entries(cmd).filter(([, value]) => value !== undefined));
    const undone = await f.history.change(f.owner, f.business, undoCommand);
    expect(undone).toMatchObject({ revision: 3, effectiveClassification: "new" });
    expect(await f.history.change(f.owner, f.business, undoCommand)).toEqual(undone);
    expect((await f.ledger.get(f.owner, f.business, f.lead.id)).revision).toBe(f.lead.revision);
    expect((await f.read()).changes).toHaveLength(3);
  });
  it("отмена не переносит старое подтверждение на новую первую оплату", async () => {
    const f = await fixture(); await f.change(); const early = await f.pay(await f.receive(), "2026-11-29T10:30:00.000Z");
    const currentFirst = { leadId: early.id, paidAt: early.paidAt }, second = await f.change({ expectedRevision: 1, expectedFirstPayment: currentFirst, classification: "existing" });
    const undo = await f.change({ action: "undo", classification: undefined, expectedRevision: 2, expectedFirstPayment: currentFirst, changeId: second.latestChangeId });
    expect(undo).toMatchObject({ classification: "new", applicability: "stale", effectiveClassification: "unknown", recordedFirstPayment: { leadId: f.lead.id, paidAt } });
  });
  it("отмена первого подтверждения возвращает неизвестную историю, а не просроченный факт", async () => {
    const f = await fixture(), saved = await f.change();
    const restored = await f.change({ action: "undo", classification: undefined, expectedRevision: 1, changeId: saved.latestChangeId });
    expect(restored).toMatchObject({ classification: "unknown", recordedFirstPayment: null, applicability: "unknown", effectiveClassification: "unknown", revision: 2 });
  });
  it("страницы привязаны к человеку и сохраняют порядок при одинаковом времени", async () => {
    const f = await fixture(); for (let i = 0; i < 4; i++) await f.change({ expectedRevision: i, classification: i % 2 ? "existing" : "new" });
    const first = await f.read({ limit: 2 }), second = await f.read({ limit: 2, cursor: first.nextCursor });
    expect([...first.changes, ...second.changes].map(x => x.revision)).toEqual([4, 3, 2, 1]); expect(second.nextCursor).toBeNull();
    const other = await fixture(); await expect(other.read({ cursor: first.nextCursor })).rejects.toThrow();
  });
  it("ошибка настоящей записи отменяет состояние, событие и команду; повтор успешен", async () => {
    const f = await fixture(), cmd = f.command();
    // NOT VALID enforces new rows without changing any prior fixture.
    const constraint = 'customer_history_failure_' + randomUUID().replaceAll('-', '');
    await pool.query(`ALTER TABLE customer_history_commands ADD CONSTRAINT ${constraint} CHECK(operation_id<>'${cmd.operationId}'::uuid) NOT VALID`);
    try { await expect(f.history.change(f.owner, f.business, cmd)).rejects.toThrow(); expect((await f.read()).person.revision).toBe(0); expect((await f.read()).changes).toEqual([]); }
    finally { await pool.query(`ALTER TABLE customer_history_commands DROP CONSTRAINT ${constraint}`); }
    expect((await f.history.change(f.owner, f.business, cmd)).revision).toBe(1);
  });
  it("SQL не может менять неизменяемые события, оставлять состояние без истории или удалять её", async () => {
    const f = await fixture(); await f.change();
    await expect(pool.query("UPDATE customer_history_states SET revision=revision+1 WHERE person_id=$1", [f.personId])).rejects.toThrow();
    await expect(pool.query("UPDATE customer_history_changes SET after_classification='existing' WHERE person_id=$1", [f.personId])).rejects.toThrow();
    await expect(pool.query("DELETE FROM customer_history_states WHERE person_id=$1", [f.personId])).rejects.toThrow();
    await expect(pool.query("DELETE FROM customer_history_commands WHERE person_id=$1", [f.personId])).rejects.toThrow();
    expect((await f.read()).person.revision).toBe(1);
    await pool.query('DELETE FROM "user" WHERE id=$1', [f.owner]);
    expect((await pool.query("SELECT count(*) FROM customer_history_changes WHERE person_id=$1", [f.personId])).rows[0].count).toBe("0");
  });
});
