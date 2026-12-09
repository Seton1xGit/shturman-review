import { z } from "zod";

export const browserInteractionSchema = z.object({
  pageId: z.string().min(1).max(128), inputTarget: z.string().min(1).max(160).nullable(),
  fields: z.array(z.object({ target: z.string().min(1).max(160),
    x: z.number().min(-16384).max(16384), y: z.number().min(-16384).max(16384),
    width: z.number().positive().max(16384), height: z.number().positive().max(16384),
  }).strict()).max(128),
}).strict();
export type BrowserSurfaceInput = { kind: "click"; x: number; y: number }
  | { kind: "insert"; text: string; target: string } | { kind: "key"; key: string };
