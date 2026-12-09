import { expect, it } from "vitest";
import { readVerifiedDirectTerms, controlFinancialGate } from "../src/server/campaigns/control-financial-admission";

const account = { clientId: "123", policyId: "fixture-contract-v1", countryId: 225, currency: "RUB", type: "CLIENT",
  vatBasisPoints: 2200, grossMultiplierBasisPoints: 12200, verifiedOn: "2026-12-01", validThrough: "2026-12-31",
  evidenceUrl: "https://example.test/fixture-only", evidenceSha256: "a".repeat(64), contractReference: "Synthetic test contract" };
const read = (accounts: unknown[]) => readVerifiedDirectTerms({ YANDEX_DIRECT_VERIFIED_TERMS: JSON.stringify({ version: 1, accounts }) });
it("keeps missing terms disabled and accepts a complete explicitly attested fixture", () => {
  expect(readVerifiedDirectTerms({})).toBeNull();
  expect(controlFinancialGate(null)).toBeUndefined();
  expect(read([account])?.accounts).toEqual([account]);
});
it.each([
  { field: "grossMultiplierBasisPoints", value: 12199 }, { field: "grossMultiplierBasisPoints", value: 12200.1 },
  { field: "grossMultiplierBasisPoints", value: 100001 }, { field: "vatBasisPoints", value: 20 },
  { field: "countryId", value: 1 }, { field: "currency", value: "USD" }, { field: "type", value: "SUBCLIENT" },
  { field: "clientId", value: "00123" }, { field: "evidenceUrl", value: "http://example.test/contract" },
  { field: "evidenceUrl", value: "https://user:password@example.test/contract" },
  { field: "evidenceUrl", value: "https://example.test/contract?token=private" },
  { field: "evidenceUrl", value: "https://example.test/contract#private" },
  { field: "evidenceSha256", value: "missing" }, { field: "contractReference", value: " " },
  { field: "verifiedOn", value: "2027-01-01" }, { field: "validThrough", value: "2026-02-30" },
])("rejects unsafe or contradictory attestation: $field=$value", ({ field, value }) => {
  expect(() => read([{ ...account, [field]: value }])).toThrow();
});
it("rejects duplicate accounts, extra fields, malformed JSON and oversized input", () => {
  expect(() => read([account, account])).toThrow();
  expect(() => read([{ ...account, allowEverything: true }])).toThrow();
  expect(() => readVerifiedDirectTerms({ YANDEX_DIRECT_VERIFIED_TERMS: "{" })).toThrow();
  expect(() => readVerifiedDirectTerms({ YANDEX_DIRECT_VERIFIED_TERMS: " ".repeat(65537) })).toThrow();
});
