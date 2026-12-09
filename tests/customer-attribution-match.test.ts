import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { customerAttributionPeriod } from "../src/server/analytics/customer-attribution-plan";
import { matchCustomerAttribution, resolveMetrikaLocalTime, type AttributionMatchDay, type AttributionMatchInput } from "../src/server/analytics/customer-attribution-match";
import type { MetrikaLogHit, MetrikaLogVisit } from "../src/server/integrations/metrika-log-data";

const now = new Date("2026-12-03T00:00:00Z"), hash = "a".repeat(64), visitor = "9007199254740993";
function fixture() {
  const input: AttributionMatchInput = { counterId: 81, uploadId: "9007199254740995", goalId: "103", identifier: { type: "CLIENT_ID", value: visitor }, sourceHash: hash,
    paidAt: "2026-11-20T10:00:00Z", permittedAt: "2026-11-21T10:00:00Z", providerCreatedAt: "2026-11-21T10:00:00Z", processedObservedAt: "2026-11-21T11:00:00Z", timeZone: "Europe/Moscow",
    scope: { state: "ready", sourceHash: "b".repeat(64), campaignIds: ["777"] } };
  const hit: MetrikaLogHit = { kind: "hit", counterId: 81, watchId: "9007199254740997", visitId: "9007199254740999", clientId: visitor, localDateTime: "2026-11-20 13:00:00", offlineUploadId: input.uploadId, goalIds: [input.goalId] };
  const visit: MetrikaLogVisit = { kind: "visit", counterId: 81, visitId: hit.visitId!, clientId: visitor, localDateTime: "2026-11-19 11:00:00", campaignId: "777", groupId: "888", adId: "999", goalIds: [input.goalId] };
  const period = customerAttributionPeriod({ paidAt: input.paidAt, permittedAt: input.permittedAt, providerCreatedAt: input.providerCreatedAt, processedObservedAt: input.processedObservedAt, timeZone: input.timeZone }, now);
  const snapshots: AttributionMatchDay[] = [];
  for (const source of ["hits", "visits"] as const) {
    const interval = period[source]!;
    for (let day = interval.from; day <= interval.to; day = new Date(Date.parse(day + "T00:00:00Z") + 86400000).toISOString().slice(0, 10)) {
      const rows = source === "hits" && day === hit.localDateTime.slice(0, 10) ? [hit] : source === "visits" && day === visit.localDateTime.slice(0, 10) ? [visit] : [];
      snapshots.push({ id: randomUUID(), generation: 1, source, day, counterId: 81, timeZone: input.timeZone, sourceHash: hash, attribution: "AUTOMATIC", current: true, state: "complete", rowCount: rows.length,
        expectedParts: rows.length ? [{ partNumber: 0, sha256: hash, rowCount: rows.length }] : [],
        parts: rows.length ? [{ partNumber: 0, sha256: hash, data: { counterId: 81, day, timeZone: input.timeZone, source, rows, rowCount: rows.length, byteLength: 100 } }] : [] });
    }
  }
  const hitDay = snapshots.find(s => s.source === "hits" && s.rowCount)!, visitDay = snapshots.find(s => s.source === "visits" && s.rowCount)!;
  return { input, hit, visit, snapshots, hitDay, visitDay };
}

function reframe(f: ReturnType<typeof fixture>, clock = now) {
  const period = customerAttributionPeriod({ paidAt: f.input.paidAt, permittedAt: f.input.permittedAt, providerCreatedAt: f.input.providerCreatedAt, processedObservedAt: f.input.processedObservedAt, timeZone: f.input.timeZone }, clock);
  const snapshots: AttributionMatchDay[] = [];
  for (const source of ["hits", "visits"] as const) {
    const interval = period[source]!;
    for (let day = interval.from; day <= interval.to; day = new Date(Date.parse(day + "T00:00:00Z") + 86400000).toISOString().slice(0, 10)) {
      const row = source === "hits" ? f.hit : f.visit;
      const rows = row.localDateTime.slice(0, 10) === day ? [row] : [];
      snapshots.push({ id: randomUUID(), generation: 1, source, day, counterId: 81, timeZone: f.input.timeZone, sourceHash: hash, attribution: "AUTOMATIC", current: true, state: "complete", rowCount: rows.length,
        expectedParts: rows.length ? [{ partNumber: 0, sha256: hash, rowCount: rows.length }] : [],
        parts: rows.length ? [{ partNumber: 0, sha256: hash, data: { counterId: 81, day, timeZone: f.input.timeZone, source, rows, rowCount: rows.length, byteLength: 100 } }] : [] });
    }
  }
  f.snapshots = snapshots; f.hitDay = snapshots.find(s => s.source === "hits" && s.rowCount)!; f.visitDay = snapshots.find(s => s.source === "visits" && s.rowCount)!;
}

it.each([
  { time: "2026-10-31 12:58:59", reason: "hit_outside_period" },
  { time: "2026-11-21 14:00:01", reason: "hit_outside_period" },
  { time: "2026-11-18 12:00:00", reason: "visit_outside_period" },
])("противоречащее время события $time не даёт положительного результата", ({ time, reason }) => {
  const f = fixture(); f.hit.localDateTime = time; reframe(f);
  expect(matchCustomerAttribution(f.input, f.snapshots, now)).toEqual({ kind: "needs_data", reason });
});

it.each([
  { time: "2026-10-31 12:59:00", kind: "candidate" },
  { time: "2026-10-31 12:58:59", kind: "needs_data" },
  { time: "2026-11-20 13:00:00", kind: "candidate" },
  { time: "2026-11-20 13:00:01", kind: "needs_data" },
])("точная граница времени визита $time", ({ time, kind }) => {
  const f = fixture(); f.visit.localDateTime = time; reframe(f);
  const result = matchCustomerAttribution(f.input, f.snapshots, now);
  expect(result.kind).toBe(kind);
  if (kind === "needs_data") expect(result).toEqual({ kind: "needs_data", reason: "visit_outside_period" });
});

it("один визит до Нового года не отвергается из-за оплаты в следующем году", () => {
  const f = fixture(), clock = new Date("2027-01-10T00:00:00Z");
  Object.assign(f.input, { paidAt: "2027-01-03T10:00:00Z", permittedAt: "2027-01-04T10:00:00Z", providerCreatedAt: "2027-01-04T10:00:00Z", processedObservedAt: "2027-01-04T11:00:00Z" });
  f.hit.localDateTime = "2027-01-03 13:00:00"; f.visit.localDateTime = "2026-12-31 11:00:00"; reframe(f, clock);
  expect(matchCustomerAttribution(f.input, f.snapshots, clock)).toMatchObject({ kind: "candidate", visitedAt: "2026-12-31T08:00:00.000Z" });
  const other = f.snapshots.find(s => s.source === "visits" && s.day === "2027-01-01")!;
  other.rowCount = 1; other.expectedParts = [{ partNumber: 0, sha256: hash, rowCount: 1 }];
  other.parts = [{ partNumber: 0, sha256: hash, data: { counterId: 81, day: other.day, timeZone: f.input.timeZone, source: "visits", rowCount: 1, byteLength: 100, rows: [{ ...f.visit, localDateTime: "2027-01-01 11:00:00" }] } }];
  expect(matchCustomerAttribution(f.input, f.snapshots, clock)).toEqual({ kind: "needs_data", reason: "ambiguous_visit" });
});

it("формально complete для сегодняшнего дня всё равно не является покрытием", () => {
  const f = fixture();
  expect(matchCustomerAttribution(f.input, f.snapshots, new Date("2026-11-21T12:00:00Z"))).toEqual({ kind: "needs_data", reason: "incomplete_coverage" });
});

it("двойственное местное время найденного визита не превращается в успех", () => {
  const f = fixture(), clock = new Date("2026-11-05T00:00:00Z");
  Object.assign(f.input, { timeZone: "America/New_York", paidAt: "2026-11-02T10:00:00Z", permittedAt: "2026-11-03T10:00:00Z", providerCreatedAt: "2026-11-03T10:00:00Z", processedObservedAt: "2026-11-03T11:00:00Z" });
  f.hit.localDateTime = "2026-11-02 05:00:00"; f.visit.localDateTime = "2026-11-01 01:30:00"; reframe(f, clock);
  expect(matchCustomerAttribution(f.input, f.snapshots, clock)).toEqual({ kind: "needs_data", reason: "uncertain_time" });
});

it("не принимает повреждённый хеш части или чужие строки при правильной шапке", () => {
  const f = fixture(); f.hitDay.parts[0]!.sha256 = "c".repeat(64);
  expect(matchCustomerAttribution(f.input, f.snapshots, now)).toEqual({ kind: "needs_data", reason: "invalid_coverage" });
  f.hitDay.parts[0]!.sha256 = hash; f.hit.counterId = 82;
  expect(matchCustomerAttribution(f.input, f.snapshots, now)).toEqual({ kind: "needs_data", reason: "invalid_coverage" });
});

it("находит собственную кампанию по полной цепочке, сохраняя точные номера и ссылки", () => {
  const f = fixture(), before = structuredClone(f);
  expect(matchCustomerAttribution(f.input, f.snapshots, now)).toEqual({ kind: "candidate", campaignId: "777", visitedAt: "2026-11-19T08:00:00.000Z", sourceHash: hash, scopeHash: "b".repeat(64),
    hit: { exportId: f.hitDay.id, generation: 1, partNumber: 0, rowIndex: 0, sha256: hash }, visit: { exportId: f.visitDay.id, generation: 1, partNumber: 0, rowIndex: 0, sha256: hash } });
  expect(f).toEqual(before);
});
it("связь через Yclid использует собственную загрузку и не сравнивает Yclid с ClientID", () => {
  const f = fixture(); f.input.identifier = { type: "YCLID", value: "12345678901234567" };
  expect(matchCustomerAttribution(f.input, f.snapshots, now).kind).toBe("candidate");
});

it.each([
  { reason: "incomplete_coverage", change: (f: ReturnType<typeof fixture>) => { f.snapshots.pop(); } },
  { reason: "invalid_coverage", change: (f: ReturnType<typeof fixture>) => { f.snapshots.push(structuredClone(f.snapshots[0]!)); } },
  { reason: "incomplete_coverage", change: (f: ReturnType<typeof fixture>) => { f.hitDay.parts = []; } },
  { reason: "invalid_coverage", change: (f: ReturnType<typeof fixture>) => { f.hitDay.parts.push(f.hitDay.parts[0]!); } },
  { reason: "stale_source", change: (f: ReturnType<typeof fixture>) => { f.visitDay.current = false; } },
  { reason: "stale_source", change: (f: ReturnType<typeof fixture>) => { f.visitDay.sourceHash = "c".repeat(64); } },
  { reason: "wrong_model", change: (f: ReturnType<typeof fixture>) => { f.visitDay.attribution = "LAST"; } },
  { reason: "invalid_coverage", change: (f: ReturnType<typeof fixture>) => { f.visitDay.counterId = 82; } },
  { reason: "invalid_coverage", change: (f: ReturnType<typeof fixture>) => { f.visitDay.rowCount++; } },
  { reason: "hit_missing", change: (f: ReturnType<typeof fixture>) => { f.hit.offlineUploadId = "123"; } },
  { reason: "goal_mismatch", change: (f: ReturnType<typeof fixture>) => { f.hit.goalIds = ["102"]; } },
  { reason: "client_mismatch", change: (f: ReturnType<typeof fixture>) => { f.hit.clientId = "123"; } },
  { reason: "visit_missing", change: (f: ReturnType<typeof fixture>) => { f.hit.visitId = null; } },
  { reason: "visit_missing", change: (f: ReturnType<typeof fixture>) => { f.visit.visitId = "123"; } },
  { reason: "client_mismatch", change: (f: ReturnType<typeof fixture>) => { f.visit.clientId = "123"; } },
  { reason: "campaign_unconfirmed", change: (f: ReturnType<typeof fixture>) => { f.visit.campaignId = "778"; } },
  { reason: "campaign_unconfirmed", change: (f: ReturnType<typeof fixture>) => { f.input.scope.state = "blocked"; } },
  { reason: "campaign_unconfirmed", change: (f: ReturnType<typeof fixture>) => { f.visit.campaignId = null; } },
] )("не подтверждает связь: $reason ($#)", ({ reason, change }) => {
  const f = fixture(); change(f);
  expect(matchCustomerAttribution(f.input, f.snapshots, now)).toEqual({ kind: "needs_data", reason });
});

it("лишнее событие собственной загрузки не отбрасывается из-за другой цели", () => {
  const f = fixture(); f.hitDay.parts[0]!.data.rows.push({ ...f.hit, watchId: "123", goalIds: ["102"] });
  f.hitDay.parts[0]!.data.rowCount++; f.hitDay.expectedParts[0]!.rowCount++; f.hitDay.rowCount++;
  expect(matchCustomerAttribution(f.input, f.snapshots, now)).toEqual({ kind: "needs_data", reason: "ambiguous_hit" });
});
it("лишний визит не отбрасывается по неподходящему клиенту", () => {
  const f = fixture(); f.visitDay.parts[0]!.data.rows.push({ ...f.visit, clientId: "123" });
  f.visitDay.parts[0]!.data.rowCount++; f.visitDay.expectedParts[0]!.rowCount++; f.visitDay.rowCount++;
  expect(matchCustomerAttribution(f.input, f.snapshots, now)).toEqual({ kind: "needs_data", reason: "ambiguous_visit" });
});

it.each([
  { value: "2026-11-20 13:00:00", zone: "UTC", expected: ["2026-11-20T13:00:00.000Z"] },
  { value: "2026-11-20 13:00:00", zone: "Asia/Yekaterinburg", expected: ["2026-11-20T08:00:00.000Z"] },
  { value: "2026-11-20 13:00:00", zone: "Asia/Kathmandu", expected: ["2026-11-20T07:15:00.000Z"] },
  { value: "2026-01-01 01:00:00", zone: "Pacific/Kiritimati", expected: ["2025-12-31T11:00:00.000Z"] },
  { value: "2026-03-08 02:30:00", zone: "America/New_York", expected: [] },
  { value: "2026-11-01 01:30:00", zone: "America/New_York", expected: ["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"] },
  { value: "2026-04-05 01:45:00", zone: "Australia/Lord_Howe", expected: ["2026-04-04T14:45:00.000Z", "2026-04-04T15:15:00.000Z"] },
  { value: "2026-02-30 12:00:00", zone: "UTC", expected: [] },
  { value: "2026-11-20 13:00:00", zone: "invalid/zone", expected: [] },
])("местное время $value / $zone", ({ value, zone, expected }) => {
  expect(resolveMetrikaLocalTime(value, zone)).toEqual(expected);
});
