import { createHmac } from "node:crypto";
import { expect, it } from "vitest";
import { customerLedgerTokenFingerprint } from "../src/server/analytics/customer-ledger-source";

it("сохраняет прежний fingerprint уже принятых заявок при выделении общего расчёта", () => {
  const key = Buffer.alloc(32, 38).toString("base64");
  const before = createHmac("sha256", Buffer.from(key, "base64")).update(JSON.stringify(["customer-ledger:v1", "source:owner:business", "sealed-token"])).digest("hex");
  expect(customerLedgerTokenFingerprint("owner", "business", "sealed-token", key)).toBe(before);
  expect(customerLedgerTokenFingerprint("other", "business", "sealed-token", key)).not.toBe(before);
  expect(customerLedgerTokenFingerprint("owner", "other", "sealed-token", key)).not.toBe(before);
});
