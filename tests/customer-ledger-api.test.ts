import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { ledgerQuery, ledgerWrite } from "../src/lib/customer-ledger-api";

const businessId = randomUUID(), query = () => new URLSearchParams({ businessId, testMode: "true", startsOn: "2026-11-29", endsOn: "2026-12-01" });
it("разбирает бизнес, режим, период и постоянную страницу без неявного true", () => {
  expect(ledgerQuery(query(), "leads")).toMatchObject({ businessId, testMode: true, startsOn: "2026-11-29", endsOn: "2026-12-01", limit: 50 });
});
it.each(["businessId", "testMode", "startsOn", "endsOn"])("отвергает повтор параметра %s", key => {
  const params = query(); params.append(key, params.get(key)!); expect(() => ledgerQuery(params, "leads")).toThrow();
});
it.each(["yes", "1", "", "FALSE"])("не принимает режим %s", mode => {
  const params = query(); params.set("testMode", mode); expect(() => ledgerQuery(params, "leads")).toThrow();
});
it("люди и история не принимают поля чужого вида запроса", () => {
  expect(() => ledgerQuery(query(), "customers")).toThrow();
  expect(() => ledgerQuery(new URLSearchParams({ businessId, testMode: "false" }), "history")).toThrow();
});
it("оплата имеет явную команду и не получает владельца из формы", () => {
  const body = { businessId, testMode: false, command: { action: "confirm_paid", operationId: randomUUID(), leadId: randomUUID(), expectedRevision: 1, paidAt: "2026-12-01T10:00:00.000Z", customer: { reference: "клиент-17" } } };
  expect(ledgerWrite.parse(body)).toEqual(body); expect(() => ledgerWrite.parse({ ...body, ownerId: randomUUID() })).toThrow();
});
