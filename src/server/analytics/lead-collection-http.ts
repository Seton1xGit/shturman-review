import { z } from "zod";
import { getPool } from "../db";
import { DomainError } from "../errors";
import { metrikaConfiguration } from "../connections/metrika";
import { LeadCollection } from "./lead-collection";

export function leadCollectionService() {
  const config = metrikaConfiguration(); if (!config || !process.env.APP_URL) throw new DomainError("Подключение аналитики ещё не настроено.", 503);
  return new LeadCollection(getPool(), config.encryptionKey, process.env.APP_URL);
}
export function collectionSourceQuery(request: Request) {
  const query = new URL(request.url).searchParams;
  if ([...query.keys()].some(key => key !== "source") || query.getAll("source").length !== 1) throw new DomainError("Проверьте адрес приёма заявок.");
  return z.uuid().parse(query.get("source"));
}
export function collectionHeaders(origin: string) { return { "Access-Control-Allow-Origin": origin, "Access-Control-Expose-Headers": "X-Shturman-First-Receipt", "Cache-Control": "no-store", Vary: "Origin" }; }
export async function readCollectionBody(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";").at(0)?.trim().toLowerCase() !== "application/json") throw new DomainError("Ожидается JSON обращения.", 415);
  const length = request.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || BigInt(length) > 4096n)) throw new DomainError("Слишком большой объём обращения.", 413);
  const reader = request.body?.getReader(); if (!reader) throw new DomainError("Нет данных обращения.");
  const parts: Uint8Array[] = []; let size = 0, timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new DomainError("Передача обращения заняла слишком долго. Повторите с тем же номером заявки.", 408)); void reader.cancel().catch(() => {}); }, 5000); });
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), expired]); if (done) break;
      size += value.byteLength; if (size > 4096) throw new DomainError("Слишком большой объём обращения.", 413); parts.push(value);
    }
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts))); }
    catch { throw new DomainError("Не удалось прочитать обращение."); }
  } finally { clearTimeout(timer); void reader.cancel().catch(() => {}); }
}
