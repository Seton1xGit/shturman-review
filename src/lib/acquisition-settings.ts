import { z } from "zod";

export const acquisitionSettingsSchema = z.object({ businessId: z.uuid(), revision: z.number().int().min(0).max(2147483646),
  versionId: z.uuid().nullable(), maximumAcquisitionKopecks: z.string().regex(/^[1-9][0-9]{0,18}$/).refine(n => BigInt(n)<=9223372036854775807n).nullable(),
  amountRubles: z.string().regex(/^(0|[1-9][0-9]*)\.[0-9]{2}$/).nullable(), changedAt: z.iso.datetime().nullable(), currency: z.literal("RUB"),
}).strict().refine(v => (v.revision===0)===(v.versionId===null) && (v.revision===0)===(v.changedAt===null) &&
  (v.maximumAcquisitionKopecks===null ? v.amountRubles===null : v.amountRubles===`${BigInt(v.maximumAcquisitionKopecks)/100n}.${(BigInt(v.maximumAcquisitionKopecks)%100n).toString().padStart(2,"0")}`));
export type AcquisitionSettings = z.infer<typeof acquisitionSettingsSchema>;
export const acquisitionSaveSchema = z.object({ current: acquisitionSettingsSchema, appliedRevision: z.number().int().positive(), operationId: z.uuid() }).strict();
