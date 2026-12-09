import { z } from "zod";
import { customerAttributionPeriod } from "./customer-attribution-plan";
import type { MetrikaLogHit, MetrikaLogVisit, parseMetrikaLogData } from "../integrations/metrika-log-data";

const id = z.string().regex(/^[1-9][0-9]{0,19}$/).refine(value => BigInt(value) <= 18446744073709551615n);
const hash = z.string().regex(/^[a-f0-9]{64}$/), instant = z.iso.datetime({ offset: true });
const inputSchema = z.object({ counterId: z.number().int().positive().max(4294967295), uploadId: id, goalId: id,
  identifier: z.object({ type: z.enum(["CLIENT_ID", "YCLID"]), value: id }).strict(), sourceHash: hash,
  paidAt: instant, permittedAt: instant, providerCreatedAt: instant, processedObservedAt: instant, timeZone: z.string().min(1).max(100),
  scope: z.object({ state: z.enum(["ready", "blocked", "empty"]), sourceHash: hash, campaignIds: z.array(id).max(10000) }).strict(),
}).strict();
export type AttributionMatchInput = z.infer<typeof inputSchema>;
export type AttributionMatchDay = { id: string; generation: number; source: "hits" | "visits"; day: string; counterId: number; timeZone: string; sourceHash: string;
  attribution: string; current: boolean; state: string; rowCount: number; expectedParts: Array<{ partNumber: number; sha256: string; rowCount: number }>;
  parts: Array<{ partNumber: number; sha256: string; data: ReturnType<typeof parseMetrikaLogData> }> };
type Reference = { exportId: string; generation: number; partNumber: number; rowIndex: number; sha256: string };
export type AttributionLocated<T> = { row: T; reference: Reference };
type Located<T> = AttributionLocated<T>;
type Reason = "invalid_context" | "outside_window" | "limit_exceeded" | "invalid_coverage" | "incomplete_coverage" | "stale_source" | "wrong_model"
  | "hit_missing" | "ambiguous_hit" | "hit_outside_period" | "goal_mismatch" | "client_mismatch" | "visit_missing" | "ambiguous_visit" | "uncertain_time" | "visit_outside_period" | "campaign_unconfirmed";
type Result = { kind: "needs_data"; reason: Reason } | { kind: "candidate"; campaignId: string; visitedAt: string; sourceHash: string; scopeHash: string; hit: Reference; visit: Reference };
const missing = (reason: Reason): Result => ({ kind: "needs_data", reason });

/** Return every matching instant, never silently choose one side of a clock change.
 * Modern, second-precision log dates only. Unsupported second-based offsets yield no match.
 */
export function resolveMetrikaLocalTime(value: string, timeZone: string): string[] {
  if (!/^20\d{2}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return [];
  const nominal = Date.parse(value.replace(" ", "T") + "Z");
  if (!Number.isFinite(nominal) || new Date(nominal).toISOString().slice(0, 19).replace("T", " ") !== value) return [];
  try {
    const formatter = new Intl.DateTimeFormat("en-US-u-ca-iso8601-nu-latn", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    const result: string[] = [];
    // Enumerate possible minute offsets, not guessed seasonal offsets. No host-local Date parsing.
    for (let offset = -1440; offset <= 1440; offset++) {
      const candidate = nominal - offset * 60000;
      const parts = formatter.formatToParts(candidate), part = (key: string) => parts.find(p => p.type === key)!.value;
      const local = `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`;
      const rendered = Date.parse(local.replace(" ", "T") + "Z");
      if (!Number.isFinite(rendered) || (rendered - candidate) % 60000 !== 0) return [];
      if (local === value) result.push(new Date(candidate).toISOString());
    }
    return result.sort();
  } catch { return []; }
}

function localDay(value: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US-u-ca-iso8601-nu-latn", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(value);
  const part = (key: string) => parts.find(p => p.type === key)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** Internal matching kernel, NOT an ownership/security boundary and NOT published customer proof.
 * Callers must authenticate/decrypt these exact snapshots and recheck all sources at publication.
 */
export function matchCustomerAttribution(input: AttributionMatchInput, snapshots: readonly AttributionMatchDay[], now: Date): Result {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return missing("invalid_context");
  const value = parsed.data;
  let period: ReturnType<typeof customerAttributionPeriod>, today: string;
  try {
    period = customerAttributionPeriod({ paidAt: value.paidAt, permittedAt: value.permittedAt, providerCreatedAt: value.providerCreatedAt, processedObservedAt: value.processedObservedAt, timeZone: value.timeZone }, now);
    today = localDay(now, value.timeZone);
  } catch { return missing("invalid_context"); }
  if (period.kind !== "candidate") return missing("outside_window");
  if (snapshots.length > 512) return missing("limit_exceeded");
  const required = (["hits", "visits"] as const).reduce((sum, source) => sum + (Date.parse(period[source]!.to) - Date.parse(period[source]!.from)) / 86400000 + 1, 0);
  if (required > 512) return missing("limit_exceeded");
  const seen = new Set<string>(), exportIds = new Set<string>();
  let scannedRows = 0;
  for (const snapshot of snapshots) {
    const interval = period[snapshot.source];
    if (!interval || !z.iso.date().safeParse(snapshot.day).success || snapshot.day < interval.from || snapshot.day > interval.to
      || snapshot.counterId !== value.counterId || snapshot.timeZone !== value.timeZone || !z.uuid().safeParse(snapshot.id).success
      || !Number.isInteger(snapshot.generation) || snapshot.generation < 1) return missing("invalid_coverage");
    const slot = `${snapshot.source}:${snapshot.day}`;
    if (seen.has(slot) || exportIds.has(snapshot.id)) return missing("invalid_coverage");
    seen.add(slot); exportIds.add(snapshot.id);
    if (!snapshot.current || snapshot.sourceHash !== value.sourceHash) return missing("stale_source");
    if (snapshot.attribution !== "AUTOMATIC") return missing("wrong_model");
    if (snapshot.state !== "complete" || snapshot.day >= today) return missing("incomplete_coverage");
    if (snapshot.expectedParts.length > 100 || snapshot.parts.length > 100) return missing("limit_exceeded");
    if (snapshot.parts.length < snapshot.expectedParts.length) return missing("incomplete_coverage");
    if (snapshot.parts.length > snapshot.expectedParts.length) return missing("invalid_coverage");
    const expected = new Map<number, { partNumber: number; sha256: string; rowCount: number }>();
    for (const part of snapshot.expectedParts) {
      if (!Number.isInteger(part.partNumber) || part.partNumber < 0 || part.partNumber > 9999 || expected.has(part.partNumber)
        || !hash.safeParse(part.sha256).success || !Number.isInteger(part.rowCount) || part.rowCount < 0 || part.rowCount > 10000) return missing("invalid_coverage");
      expected.set(part.partNumber, part);
    }
    let rows = 0, bytes = 0;
    for (const part of snapshot.parts) {
      const metadata = expected.get(part.partNumber), data = part.data;
      if (!metadata || metadata.sha256 !== part.sha256 || metadata.rowCount !== data.rowCount || data.rowCount !== data.rows.length
        || data.source !== snapshot.source || data.day !== snapshot.day || data.counterId !== value.counterId || data.timeZone !== value.timeZone
        || !Number.isInteger(data.byteLength) || data.byteLength < 1 || data.byteLength > 8388608) return missing("invalid_coverage");
      expected.delete(part.partNumber); rows += data.rowCount; bytes += data.byteLength;
      for (const row of data.rows) if (row.counterId !== value.counterId || row.kind !== (snapshot.source === "hits" ? "hit" : "visit") || row.localDateTime.slice(0, 10) !== snapshot.day) return missing("invalid_coverage");
    }
    if (expected.size || rows !== snapshot.rowCount) return missing("invalid_coverage");
    scannedRows += rows;
    if (rows > 100000 || bytes > 67108864 || scannedRows > 1000000) return missing("limit_exceeded");
  }
  if (seen.size !== required) return missing("incomplete_coverage");

  const hits: Located<MetrikaLogHit>[] = [], visits: Located<MetrikaLogVisit>[] = [];
  for (const snapshot of snapshots) for (const part of snapshot.parts) for (let index = 0; index < part.data.rows.length; index++) {
    const row = part.data.rows[index]!;
    if (row.kind === "hit" && row.offlineUploadId === value.uploadId && hits.length < 2)
      hits.push({ row, reference: { exportId: snapshot.id, generation: snapshot.generation, partNumber: part.partNumber, rowIndex: index, sha256: part.sha256 } });
  }
  const visitId = hits.length === 1 ? hits[0]!.row.visitId : null;
  for (const snapshot of snapshots) for (const part of snapshot.parts) for (let index = 0; index < part.data.rows.length; index++) {
    const row = part.data.rows[index]!;
    if (row.kind === "visit" && row.visitId === visitId && visits.length < 2)
      visits.push({ row, reference: { exportId: snapshot.id, generation: snapshot.generation, partNumber: part.partNumber, rowIndex: index, sha256: part.sha256 } });
  }
  return matchAttributionSelection(value, hits, visits, now);
}

/** Shared bounded selection only. The caller must separately prove full authenticated scan coverage. */
export function matchAttributionSelection(input: AttributionMatchInput, hits: readonly AttributionLocated<MetrikaLogHit>[], visits: readonly AttributionLocated<MetrikaLogVisit>[], now: Date): Result {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return missing("invalid_context");
  const value = parsed.data;
  let period: ReturnType<typeof customerAttributionPeriod>;
  try { period = customerAttributionPeriod({ paidAt: value.paidAt, permittedAt: value.permittedAt, providerCreatedAt: value.providerCreatedAt, processedObservedAt: value.processedObservedAt, timeZone: value.timeZone }, now); }
  catch { return missing("invalid_context"); }
  if (period.kind !== "candidate") return missing("outside_window");
  if (hits.length > 1) return missing("ambiguous_hit");
  const hit = hits[0]; if (!hit) return missing("hit_missing");
  if (hit.row.counterId !== value.counterId || hit.row.offlineUploadId !== value.uploadId) return missing("invalid_coverage");
  if (!hit.row.goalIds.includes(value.goalId)) return missing("goal_mismatch");
  if (value.identifier.type === "CLIENT_ID" && hit.row.clientId !== value.identifier.value) return missing("client_mismatch");
  if (!hit.row.visitId) return missing("visit_missing");
  if (visits.length > 1) return missing("ambiguous_visit");
  const visit = visits[0]; if (!visit) return missing("visit_missing");
  if (visit.row.counterId !== value.counterId || visit.row.visitId !== hit.row.visitId) return missing("invalid_coverage");
  if ((value.identifier.type === "CLIENT_ID" && visit.row.clientId !== value.identifier.value)
    || (hit.row.clientId !== null && visit.row.clientId !== null && hit.row.clientId !== visit.row.clientId)) return missing("client_mismatch");
  const hitTimes = resolveMetrikaLocalTime(hit.row.localDateTime, value.timeZone), visitTimes = resolveMetrikaLocalTime(visit.row.localDateTime, value.timeZone);
  if (hitTimes.length !== 1 || visitTimes.length !== 1) return missing("uncertain_time");
  const visitedAt = visitTimes[0]!, visited = Date.parse(visitedAt), hitAt = Date.parse(hitTimes[0]!);
  if (hitAt < Date.parse(period.earliestVisitAt) || hitAt > Date.parse(period.processedObservedAt)) return missing("hit_outside_period");
  if (visited < Date.parse(period.earliestVisitAt) || visited > Date.parse(period.paidAt) || visited > hitAt) return missing("visit_outside_period");
  if (value.scope.state !== "ready" || !visit.row.campaignId || !value.scope.campaignIds.includes(visit.row.campaignId)) return missing("campaign_unconfirmed");
  return { kind: "candidate", campaignId: visit.row.campaignId, visitedAt, sourceHash: value.sourceHash, scopeHash: value.scope.sourceHash, hit: hit.reference, visit: visit.reference };
}
