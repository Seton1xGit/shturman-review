import { z } from "zod";

export const businessDescriptionFields = ["name", "services", "city", "website", "offer"] as const;
export const businessDescriptionValuesSchema = z.object({
  name: z.string(), services: z.string(), city: z.string(), website: z.string(), offer: z.string(),
}).strict();
export type BusinessDescriptionValues = z.infer<typeof businessDescriptionValuesSchema>;
export const businessDescriptionSchema = z.object({
  businessId: z.uuid(), contentHash: z.string().regex(/^[a-f0-9]{64}$/), values: businessDescriptionValuesSchema,
}).strict();
export type BusinessDescription = z.infer<typeof businessDescriptionSchema>;
