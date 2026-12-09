import { z } from "zod";

const uuid = z.uuid().transform(value => value.toLowerCase());
const instant = z.iso.datetime({ precision: 3 });
const revision = z.number().int().min(0).max(2147483646);
export const customerHistoryClassification = z.enum(["unknown", "new", "existing"]);
export const customerFirstPayment = z.object({ leadId: uuid, paidAt: instant }).strict();
export const customerHistorySnapshot = z.object({ classification: customerHistoryClassification, firstPayment: customerFirstPayment.nullable() }).strict()
  .refine(value => value.classification === "unknown" || value.firstPayment !== null);
export const customerHistoryScope = z.object({ personId: uuid, testMode: z.boolean() }).strict();
const fields = { operationId: uuid, personId: uuid, testMode: z.boolean(), expectedRevision: revision, expectedFirstPayment: customerFirstPayment.nullable() };
export const customerHistoryCommand = z.discriminatedUnion("action", [
  z.object({ ...fields, action: z.literal("set_history"), classification: customerHistoryClassification }).strict(),
  z.object({ ...fields, action: z.literal("undo"), changeId: uuid }).strict(),
]);
export const customerHistoryPerson = z.object({
  personId: uuid, testMode: z.boolean(), revision, classification: customerHistoryClassification,
  recordedFirstPayment: customerFirstPayment.nullable(), firstPayment: customerFirstPayment.nullable(), firstLeadExternalId: uuid.nullable(),
  applicability: z.enum(["unknown", "confirmed", "stale", "no_payment"]), effectiveClassification: customerHistoryClassification,
  latestChangeId: uuid.nullable(),
}).strict().superRefine((value, context) => {
  const same = JSON.stringify(value.firstPayment) === JSON.stringify(value.recordedFirstPayment);
  const applicability = !value.firstPayment ? "no_payment" : value.classification === "unknown" ? "unknown" : !same ? "stale" : "confirmed";
  if ((value.firstPayment === null) !== (value.firstLeadExternalId === null) || (value.revision === 0) !== (value.latestChangeId === null) || (value.revision === 0 && (value.classification !== "unknown" || value.recordedFirstPayment !== null)) ||
      (value.classification !== "unknown" && !value.recordedFirstPayment) || value.applicability !== applicability ||
      value.effectiveClassification !== (applicability === "confirmed" ? value.classification : "unknown")) context.addIssue({ code: "custom", message: "История клиента противоречит первой оплате." });
});
export const customerHistoryChange = z.object({
  id: uuid, revision: revision.refine(value => value > 0), kind: z.enum(["set_history", "undo"]),
  before: customerHistorySnapshot, after: customerHistorySnapshot, undoOf: uuid.nullable(), createdAt: instant,
}).strict().refine(value => (value.kind === "undo") === (value.undoOf !== null));
export const customerHistoryPage = z.object({
  businessId: uuid, person: customerHistoryPerson, changes: z.array(customerHistoryChange).max(50), nextCursor: z.string().max(2048).nullable(),
}).strict().refine(value => value.changes.every((change, i) => change.revision <= value.person.revision && (i === 0 || change.revision === value.changes[i - 1]!.revision - 1)));
export const customerHistoryOptions = z.object({ limit: z.number().int().min(1).max(50).default(25), cursor: z.string().min(1).max(2048).optional() }).strict();
export const customerHistoryWrite = z.object({ businessId: uuid, command: customerHistoryCommand }).strict();
const historyQuery = z.object({ businessId: uuid, personId: uuid, testMode: z.enum(["true", "false"]).transform(value => value === "true"),
  limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).transform(Number).optional(), cursor: z.string().min(1).max(2048).optional() }).strict();
export function customerHistoryQuery(params: URLSearchParams) {
  const entries = z.array(z.tuple([z.string(), z.string()])).refine(value => new Set(value.map(([key]) => key)).size === value.length).parse([...params]);
  return historyQuery.parse(Object.fromEntries(entries));
}
export type CustomerFirstPayment = z.infer<typeof customerFirstPayment>;
export type CustomerHistorySnapshot = z.infer<typeof customerHistorySnapshot>;
export type CustomerHistoryPerson = z.infer<typeof customerHistoryPerson>;
