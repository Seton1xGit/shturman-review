import { z } from "zod";

const instant = z.iso.datetime().transform(value => new Date(value).toISOString());
const revision = z.number().int().min(1).max(2147483647);
const count = z.string().regex(/^(0|[1-9]\d{0,18})$/);
export const customerReference = z.string().max(512).transform(value => value.normalize("NFKC").trim()).pipe(z.string().min(1).max(128).refine(value => !/\p{C}/u.test(value)));
export const receiveCustomerLead = z.object({
  operationId: z.uuid(), externalId: z.uuid(), occurredAt: instant, testMode: z.boolean(),
  clientId: z.string().regex(/^\d{1,32}$/).optional(), yclid: z.string().regex(/^\d{1,64}$/).optional(),
}).strict();
const commandFields = { operationId: z.uuid(), leadId: z.uuid(), expectedRevision: revision };
export const customerChangeCommand = z.discriminatedUnion("action", [
  z.object({ action: z.literal("set_status"), ...commandFields, status: z.enum(["new", "booked", "lost"]) }).strict(),
  z.object({ action: z.literal("confirm_paid"), ...commandFields, paidAt: instant, customer: z.union([
    z.object({ id: z.uuid() }).strict(), z.object({ reference: customerReference }).strict(),
  ]) }).strict(),
  z.object({ action: z.literal("undo"), ...commandFields, changeId: z.uuid() }).strict(),
]);
export const customerRecordState = z.object({ status: z.enum(["new", "booked", "paid", "lost"]), customerId: z.uuid().nullable(), paidAt: instant.nullable() }).strict()
  .refine(value => value.status === "paid" ? value.customerId !== null && value.paidAt !== null : value.customerId === null && value.paidAt === null);
export const customerLeadView = z.object({
  id: z.uuid(), externalId: z.uuid(), testMode: z.boolean(), occurredAt: instant, receivedAt: instant,
  status: z.enum(["new", "booked", "paid", "lost"]), revision, customerId: z.uuid().nullable(), paidAt: instant.nullable(), latestChangeId: z.uuid().nullable(),
  provenance: z.literal("website_reported"), attribution: z.literal("unknown"),
}).strict().refine(value => customerRecordState.safeParse({ status: value.status, customerId: value.customerId, paidAt: value.paidAt }).success &&
  ((value.revision === 1) === (value.latestChangeId === null)) && (!value.paidAt || value.paidAt >= value.occurredAt));
const date = z.iso.date();
export const customerLedgerPeriod = z.object({ startsOn: date, endsOn: date, testMode: z.boolean() }).strict()
  .refine(value => value.startsOn <= value.endsOn && (Date.parse(value.endsOn) - Date.parse(value.startsOn)) / 86400000 < 90);
export const customerLedgerSummary = z.object({
  startsOn: date, endsOn: date, testMode: z.boolean(), timeZone: z.literal("Europe/Moscow"), basis: z.literal("lead_cohort"),
  leads: count, paidLeads: count, confirmedPeople: count, newPeople: count,
  adAttributedCustomers: z.null(), costPerCustomer: z.null(), attributionReason: z.literal("attribution_pending"), checkedAt: instant,
}).strict().refine(value => value.startsOn <= value.endsOn && BigInt(value.newPeople) <= BigInt(value.confirmedPeople) &&
  BigInt(value.confirmedPeople) <= BigInt(value.paidLeads) && BigInt(value.paidLeads) <= BigInt(value.leads));
export type CustomerLead = z.infer<typeof customerLeadView>;
export type CustomerRecordState = z.infer<typeof customerRecordState>;
