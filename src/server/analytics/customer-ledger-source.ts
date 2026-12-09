import { createHmac } from "node:crypto";

/** Preserve the original customer-ledger:v1 fingerprint for already stored leads. */
export function customerLedgerTokenFingerprint(owner: string, business: string, envelope: string, encryptionKey: string) {
  return createHmac("sha256", Buffer.from(encryptionKey, "base64"))
    .update(JSON.stringify(["customer-ledger:v1", `source:${owner}:${business}`, envelope])).digest("hex");
}
