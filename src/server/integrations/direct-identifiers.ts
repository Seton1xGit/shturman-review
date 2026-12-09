import { z } from "zod";

const maximumLong = 9223372036854775807n;
export const adIdSchema = z.union([
  z.number().int().positive().safe(),
  z.string().refine(value => /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= maximumLong),
]);
export type AdId = z.infer<typeof adIdSchema>;
export function publicAdId(value: string): AdId {
  const exact = String(adIdSchema.parse(value));
  return BigInt(exact) <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(exact) : exact;
}

/** Node 24 supplies the original numeric token before its rounded Number is used. */
export function parseDirectJson(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value === "number" && _key === "Id" && context?.source && !/^-?[0-9]+$/.test(context.source)) return context.source;
    if (typeof value === "number" && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)) {
      if (!context?.source) throw new Error("Среда не поддерживает точное чтение номеров Директа.");
      return context.source;
    }
    return value;
  });
}

/** Only native Id/Ids fields are encoded as integers; numeric ad text remains text. */
export function stringifyDirectJson(value: unknown): string {
  const raw = (JSON as unknown as { rawJSON?: (text: string) => unknown }).rawJSON;
  function identifier(item: unknown) {
    if (typeof item !== "string" && typeof item !== "number") return item;
    const checked = adIdSchema.parse(item);
    if (typeof checked === "number") return checked;
    if (!raw) throw new Error("Среда не поддерживает точную отправку номеров Директа.");
    return raw(checked);
  }
  return JSON.stringify(value, (key, item: unknown) => key === "Id" ? identifier(item) : key === "Ids" && Array.isArray(item) ? item.map(identifier) : item);
}
