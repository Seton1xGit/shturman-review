import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { leadOperationId, uuidFromName } from "../src/server/analytics/lead-operation-id";

it("совпадает с опубликованным примером UUIDv5 из RFC 9562 A.4", () => {
  expect(uuidFromName("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "www.example.com")).toBe("2ed6657d-e927-568b-95e1-2665a8aea6a2");
});
it("повтор стабилен, а владелец, бизнес и режим имеют разные номера", () => {
  const business = randomUUID(), externalId = randomUUID(), original = leadOperationId("Owner", business, true, externalId);
  expect(leadOperationId("Owner", business, true, externalId)).toBe(original);
  expect(leadOperationId("Owner", business.toUpperCase(), true, externalId.toUpperCase())).toBe(original);
  expect(new Set([original, leadOperationId("Owner", business, false, externalId), leadOperationId("owner", business, true, externalId), leadOperationId("Owner", randomUUID(), true, externalId)]).size).toBe(4);
});
