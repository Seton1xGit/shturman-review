import { z } from "zod";
import { receiveCustomerLead } from "./customer-ledger";

export const collectionEvent = receiveCustomerLead.omit({ operationId: true, testMode: true }).extend({ externalId: z.uuid().transform(value => value.toLowerCase()) });
export const collectionCommand = z.discriminatedUnion("action", [
  z.object({ action: z.literal("enable"), businessId: z.uuid(), operationId: z.uuid(), testMode: z.boolean() }).strict(),
  z.object({ action: z.literal("disable"), businessId: z.uuid(), operationId: z.uuid(), sourceId: z.uuid() }).strict(),
]);
export const collectionSourceView = z.object({
  id: z.uuid(), businessId: z.uuid(), testMode: z.boolean(), origin: z.url(), state: z.enum(["active", "disabled", "stale"]), createdAt: z.iso.datetime(),
}).strict();
export const collectionAcknowledgement = z.object({ accepted: z.literal(true), externalId: z.uuid(), testMode: z.boolean(), provenance: z.literal("website_reported") }).strict();
