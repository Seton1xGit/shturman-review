import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { customerChangeCommand, customerLeadView, customerLedgerSummary, receiveCustomerLead } from "../src/lib/customer-ledger";

const base = () => ({ operationId: randomUUID(), externalId: randomUUID(), occurredAt: "2026-11-30T10:00:00.000Z", testMode: false });
describe("Публичный формат учёта клиентов", () => {
  it("не превращает длинные идентификаторы посетителя в числа", () => {
    expect(receiveCustomerLead.parse({ ...base(), clientId: "18446744073709551615" }).clientId).toBe("18446744073709551615");
    expect(receiveCustomerLead.safeParse({ ...base(), clientId: 12345 }).success).toBe(false);
  });
  it("не принимает владельца, оплату и рекламную кампанию из сообщения сайта", () => {
    for (const extra of [{ ownerId: "foreign" }, { status: "paid" }, { campaignId: "123" }, { customerId: randomUUID() }]) {
      expect(receiveCustomerLead.safeParse({ ...base(), ...extra }).success).toBe(false);
    }
  });
  it("оплата требует ровно один способ выбрать постоянного клиента", () => {
    const data = { action: "confirm_paid", operationId: randomUUID(), leadId: randomUUID(), expectedRevision: 1, paidAt: "2026-11-30T11:00:00.000Z" };
    expect(customerChangeCommand.safeParse({ ...data, customer: { reference: "client-1" } }).success).toBe(true);
    expect(customerChangeCommand.safeParse({ ...data, customer: { id: randomUUID() } }).success).toBe(true);
    expect(customerChangeCommand.safeParse(data).success).toBe(false);
    expect(customerChangeCommand.safeParse({ ...data, customer: { id: randomUUID(), reference: "client-1" } }).success).toBe(false);
    expect(customerChangeCommand.safeParse({ ...data, customer: { reference: "   " } }).success).toBe(false);
  });
  it("нельзя присвоить оплату обычной сменой состояния", () => {
    expect(customerChangeCommand.safeParse({ action: "set_status", operationId: randomUUID(), leadId: randomUUID(), expectedRevision: 1, status: "paid" }).success).toBe(false);
  });
  it("возврат требует конкретное последнее изменение и версию", () => {
    expect(customerChangeCommand.safeParse({ action: "undo", operationId: randomUUID(), leadId: randomUUID(), expectedRevision: 1 }).success).toBe(false);
  });
  it("оплаченная карточка без человека и времени не проходит", () => {
    const lead = { id: randomUUID(), externalId: randomUUID(), testMode: false, occurredAt: "2026-11-30T10:00:00.000Z", receivedAt: "2026-11-30T10:00:01.000Z", status: "paid", revision: 1, customerId: null, paidAt: null, latestChangeId: null, provenance: "website_reported", attribution: "unknown" };
    expect(customerLeadView.safeParse(lead).success).toBe(false);
  });
  it("не выдаёт непроверенную цену клиента за ноль", () => {
    const report = { startsOn: "2026-11-01", endsOn: "2026-11-30", testMode: false, timeZone: "Europe/Moscow", basis: "lead_cohort", leads: "2", paidLeads: "1", confirmedPeople: "1", newPeople: "1", adAttributedCustomers: null, costPerCustomer: null, attributionReason: "attribution_pending", checkedAt: "2026-11-30T11:00:00.000Z" };
    expect(customerLedgerSummary.safeParse(report).success).toBe(true);
    expect(customerLedgerSummary.safeParse({ ...report, costPerCustomer: "0" }).success).toBe(false);
    expect(customerLedgerSummary.safeParse({ ...report, confirmedPeople: "2" }).success).toBe(false);
  });
});
