import { z } from "zod";
import { MetrikaError } from "./metrika";
import { metrikaLogPlan } from "./metrika-logs";

const uint64 = 18446744073709551615n, uint32 = 4294967295n;
const contextInput = z.object({ counterId: z.number().int().positive().max(4294967295), day: z.string(), timeZone: z.string(), source: z.enum(["hits", "visits"]) }).strict();
export type MetrikaLogHit = { kind: "hit"; counterId: number; watchId: string; visitId: string | null; clientId: string | null; localDateTime: string; offlineUploadId: string | null; goalIds: string[] };
export type MetrikaLogVisit = { kind: "visit"; counterId: number; visitId: string; clientId: string | null; localDateTime: string; campaignId: string | null; groupId: string | null; adId: string | null; goalIds: string[] };

function numberId(value: string, maximum = uint64): string {
  if (!/^[1-9][0-9]{0,19}$/.test(value) || BigInt(value) > maximum) throw Error();
  return value;
}
function optionalId(value: string, maximum = uint64): string | null {
  return value === "" || value === "0" ? null : numberId(value, maximum);
}
function goals(value: string): string[] {
  if (!value.startsWith("[") || !value.endsWith("]")) throw Error();
  const content = value.slice(1, -1).trim();
  if (!content) return [];
  const items = content.split(","); if (items.length > 1000) throw Error();
  return items.map(item => numberId(item.trim(), uint32));
}
function cells(line: string): string[] {
  if (Buffer.byteLength(line, "utf8") > 65536) throw Error();
  if (line.endsWith("\r")) line = line.slice(0, -1);
  if (line.includes("\r") || line.includes("\u0000")) throw Error();
  return line.split("\t").map(cell => {
    if (cell.startsWith('"') && cell.endsWith('"') && cell.length >= 2) cell = cell.slice(1, -1);
    // Selected IDs, calendar times and numeric arrays never contain embedded quotes or escapes.
    if (cell.includes('"') || cell.includes("\\")) throw Error();
    return cell;
  });
}
function localDateTime(value: string, day: string): string {
  if (!/^20[0-9]{2}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$/.test(value) || value.slice(0, 10) !== day) throw Error();
  // UTC is used only to validate calendar components. The result remains counter-local text.
  const nominal = value.replace(" ", "T");
  if (new Date(nominal + "Z").toISOString().slice(0, 19) !== nominal) throw Error();
  return value;
}

/** Fixed numeric/date columns only. No person count, campaign attribution or UTC conversion is inferred. */
export function parseMetrikaLogData(raw: unknown, context: unknown, now = new Date()) {
  try {
    const parsed = contextInput.parse(context), { counterId, day, timeZone, source } = parsed;
    const plan = metrikaLogPlan({ day, timeZone, source }, now);
    if (!(raw instanceof Uint8Array) || raw.byteLength === 0 || raw.byteLength > 8388608) throw Error();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw), lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    if (lines.length < 1 || lines.length > 10001) throw Error();
    const first = lines.shift(); if (first === undefined) throw Error();
    const header = cells(first);
    if (header.length !== plan.fields.length || new Set(header).size !== header.length || !plan.fields.every(field => header.includes(field))) throw Error();
    const rows: Array<MetrikaLogHit | MetrikaLogVisit> = [], identities = new Set<string>();
    const prefix = source === "hits" ? "ym:pv:" : "ym:s:";
    for (const line of lines) {
      const values = cells(line); if (values.length !== header.length) throw Error();
      const read = (suffix: string) => { const value = values[header.indexOf(prefix + suffix)]; if (value === undefined) throw Error(); return value; };
      if (read("counterID") !== String(counterId)) throw Error();
      const dateTime = localDateTime(read("dateTime"), day), clientId = optionalId(read("clientID")), goalIds = goals(read("goalsID"));
      if (source === "hits") {
        const watchId = numberId(read("watchID"));
        if (identities.has(watchId)) throw Error(); identities.add(watchId);
        rows.push({ kind: "hit", counterId, watchId, visitId: optionalId(read("visitID")), clientId, localDateTime: dateTime, offlineUploadId: optionalId(read("offlineUploadingID")), goalIds });
      } else {
        const visitId = numberId(read("visitID"));
        if (identities.has(visitId)) throw Error(); identities.add(visitId);
        rows.push({ kind: "visit", counterId, visitId, clientId, localDateTime: dateTime, campaignId: optionalId(read("automaticDirectClickOrder"), uint32), groupId: optionalId(read("automaticDirectBannerGroup")), adId: optionalId(read("automaticDirectClickBanner")), goalIds });
      }
    }
    return { counterId, day, timeZone, source, rows, rowCount: rows.length, byteLength: raw.byteLength };
  } catch { throw new MetrikaError("invalid_response"); }
}
