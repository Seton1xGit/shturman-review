import { z } from "zod";
import { customerChangeCommand, customerLeadView, customerLedgerPeriod, customerLedgerSummary, customerRecordState, customerReference } from "./customer-ledger";

const scope = { businessId: z.uuid(), testMode: z.boolean() };
const cursor = z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/).nullable();
const page = { limit: z.number().int().min(1).max(100).default(50), cursor: cursor.optional() };
export const ledgerWrite = z.object({ ...scope, command: customerChangeCommand }).strict();
export const ledgerList = z.object({ ...scope, listScope: z.literal("all_time"), leads: z.array(customerLeadView).max(100), nextCursor: cursor, summary: customerLedgerSummary }).strict()
  .refine(value => value.summary.testMode === value.testMode && value.leads.every(lead => lead.testMode === value.testMode));
export const ledgerPerson = z.object({ id: z.uuid(), reference: customerReference }).strict();
export const ledgerPeople = z.object({ ...scope, people: z.array(ledgerPerson).max(100), nextCursor: cursor }).strict();
export const ledgerHistory = z.object({ ...scope, lead: customerLeadView, changes: z.array(z.object({
  id: z.uuid(), revision: z.number().int().min(2), kind: z.enum(["set_status", "confirm_paid", "undo"]), before: customerRecordState, after: customerRecordState, undoOf: z.uuid().nullable(), createdAt: z.iso.datetime(),
}).strict()).max(100), nextCursor: cursor, people: z.array(ledgerPerson).max(201) }).strict().refine(value => {
  const ids = new Set([value.lead.customerId, ...value.changes.flatMap(change => [change.before.customerId, change.after.customerId])].filter((id): id is string => id !== null));
  return value.lead.testMode === value.testMode && value.people.length === ids.size && new Set(value.people.map(person => person.id)).size === ids.size && value.people.every(person => ids.has(person.id)) && value.changes.every(change => change.revision <= value.lead.revision);
});
export type LedgerHistory = z.infer<typeof ledgerHistory>;
export type LedgerPeople = z.infer<typeof ledgerPeople>;
export type LedgerList = z.infer<typeof ledgerList>;
export type LedgerCommand = z.infer<typeof customerChangeCommand>;

export function ledgerQuery(params: URLSearchParams, kind: "leads" | "customers" | "history") {
  const allowed = ["businessId", "testMode", "cursor", "limit", ...(kind === "leads" ? ["startsOn", "endsOn"] : kind === "history" ? ["leadId"] : [])];
  if ([...params.keys()].some(key => !allowed.includes(key) || params.getAll(key).length !== 1)) throw Error("Invalid ledger query");
  const common = z.object({ ...scope, ...page }).strict().parse({ businessId: params.get("businessId"), testMode: z.enum(["true", "false"]).parse(params.get("testMode")) === "true",
    ...(params.has("limit") ? { limit: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).parse(params.get("limit")) } : {}), ...(params.has("cursor") ? { cursor: params.get("cursor") } : {}) });
  return { ...common, ...(kind === "leads" ? customerLedgerPeriod.parse({ testMode: common.testMode, startsOn: params.get("startsOn"), endsOn: params.get("endsOn") }) : {}),
    ...(kind === "history" ? { leadId: z.uuid().parse(params.get("leadId")) } : {}) };
}
