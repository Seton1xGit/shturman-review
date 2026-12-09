import { createHash } from "node:crypto";
import { z } from "zod";

// Stable application namespace; changing it changes previously assigned command IDs.
const namespace = "b39394de-d1cb-4a2a-a562-d3890cfe77c4";
export function uuidFromName(namespaceId: string, name: string) {
  const prefix = Buffer.from(z.uuid().parse(namespaceId).replaceAll("-", ""), "hex");
  const bytes = createHash("sha1").update(prefix).update(z.string().min(1).max(1024).parse(name), "utf8").digest().subarray(0, 16);
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x50, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString("hex"); return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}
export function leadOperationId(owner: string, business: string, testMode: boolean, externalId: string) {
  return uuidFromName(namespace, JSON.stringify([z.string().min(1).max(256).parse(owner), z.uuid().parse(business).toLowerCase(), z.boolean().parse(testMode), z.uuid().parse(externalId).toLowerCase()]));
}
