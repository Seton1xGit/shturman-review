import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { ledgerHistory } from "../src/lib/customer-ledger-api";

const person = randomUUID(), change = randomUUID(), time = "2026-11-29T11:00:00.000Z";
function value() {
  return { businessId: randomUUID(), testMode: true, lead: { id: randomUUID(), externalId: randomUUID(), testMode: true, occurredAt: "2026-11-29T10:00:00.000Z", receivedAt: time, status: "paid", revision: 2, customerId: person, paidAt: time, latestChangeId: change, provenance: "website_reported", attribution: "unknown" },
    changes: [{ id: change, revision: 2, kind: "confirm_paid", before: { status: "new", customerId: null, paidAt: null }, after: { status: "paid", customerId: person, paidAt: time }, undoOf: null, createdAt: time }], nextCursor: null, people: [{ id: person, reference: "клиент-17" }] };
}
it("полный ответ связывает заявку и историю с ровно нужным номером", () => { expect(ledgerHistory.parse(value()).people).toEqual([{ id: person, reference: "клиент-17" }]); });
it.each(["missing", "extra", "duplicate"])("ответ %s не может потерять, подмешать или продублировать человека", kind => {
  const data = value(); data.people = kind === "missing" ? [] : [...data.people, kind === "duplicate" ? data.people[0]! : { id: randomUUID(), reference: "другой номер" }]; expect(() => ledgerHistory.parse(data)).toThrow();
});
it("история из более новой версии не маскируется старой заявкой", () => {
  const data = value(); data.changes[0]!.revision = 3; expect(() => ledgerHistory.parse(data)).toThrow();
});
