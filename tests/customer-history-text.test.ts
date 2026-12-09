import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { describeCustomerChange } from "../src/lib/customer-history-text";
import type { LedgerHistory } from "../src/lib/customer-ledger-api";

const first = randomUUID(), second = randomUUID(), people = [{ id: first, reference: "клиент-17" }, { id: second, reference: "клиент-23" }];
const paid = { status: "paid" as const, customerId: first, paidAt: "2026-11-29T10:00:00.000Z" };
const change = (extra: object = {}): LedgerHistory["changes"][number] => ({ id: randomUUID(), revision: 3, kind: "confirm_paid", before: paid, after: { ...paid, customerId: second, paidAt: "2026-11-29T11:00:00.000Z" }, undoOf: null, createdAt: "2026-11-29T12:00:00.000Z", ...extra });
it("уточнение оплаты объясняет смену человека и времени, а не только paid→paid", () => {
  const text = describeCustomerChange(change(), people); expect(text).toContain("клиент-17"); expect(text).toContain("клиент-23"); expect(text).toContain("13:00:00"); expect(text).toContain("14:00:00"); expect(text).toContain("Москв");
});
it("возврат объясняет прежнее значение номера", () => {
  expect(describeCustomerChange(change({ kind: "undo", undoOf: randomUUID() }), people)).toContain("Возврат изменения");
});
it("изменение записи в отказ понятно без кодов статуса", () => {
  const text = describeCustomerChange(change({ kind: "set_status", before: { status: "booked", customerId: null, paidAt: null }, after: { status: "lost", customerId: null, paidAt: null } }), []);
  expect(text).toContain("Записался"); expect(text).toContain("Не стал клиентом"); expect(text).not.toContain("booked");
});
