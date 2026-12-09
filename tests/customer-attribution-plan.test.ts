import { expect, it } from "vitest";
import { customerAttributionDayBatch, customerAttributionPeriod } from "../src/server/analytics/customer-attribution-plan";

const input = { paidAt: "2026-12-01T10:00:00Z", permittedAt: "2026-12-02T12:00:00Z", providerCreatedAt: "2026-12-02T12:00:01Z", processedObservedAt: "2026-12-02T12:05:00Z", timeZone: "UTC" };
const now = new Date("2026-12-03T09:00:00Z");

it("различает день оплаты и обработки, сохраняя точную нижнюю границу", () => {
  expect(customerAttributionPeriod(input, now)).toMatchObject({ version: 1, kind: "candidate", timeZone: "UTC", earliestVisitAt: "2026-11-11T11:59:00.000Z", visits: { from: "2026-11-11", to: "2026-12-01" }, hits: { from: "2026-11-11", to: "2026-12-02" } });
});

it("точная граница включена, даже одна миллисекунда за границей не даёт подходящего периода", () => {
  expect(customerAttributionPeriod({ ...input, paidAt: "2026-11-11T11:59:00Z" }, now).kind).toBe("candidate");
  expect(customerAttributionPeriod({ ...input, paidAt: "2026-11-11T11:58:59.999Z" }, now)).toMatchObject({ kind: "outside_window", hits: null, visits: null });
});

it.each([
  { timeZone: "Etc/GMT+12", from: "2026-12-09", paidDay: "2026-12-30", processedDay: "2026-12-31" },
  { timeZone: "Pacific/Kiritimati", from: "2026-12-11", paidDay: "2027-01-01", processedDay: "2027-01-01" },
  { timeZone: "Asia/Yekaterinburg", from: "2026-12-10", paidDay: "2026-12-31", processedDay: "2027-01-01" },
])("вычисляет календарь $timeZone через Новый год", ({ timeZone, from, paidDay, processedDay }) => {
  const value = { paidAt: "2026-12-31T10:00:00Z", permittedAt: "2026-12-31T11:00:00Z", providerCreatedAt: "2026-12-31T11:00:00Z", processedObservedAt: "2027-01-01T00:30:00Z", timeZone };
  expect(customerAttributionPeriod(value, new Date("2027-01-02T00:30:00Z"))).toMatchObject({ visits: { from, to: paidDay }, hits: { from, to: processedDay } });
});

it("выдаёт все 43 пары день/тип семёрками без пропусков и дублей", () => {
  let batch = customerAttributionDayBatch(input, now);
  const items = [...batch.items];
  for (let turn = 0; !batch.enumerationDone && turn < 10; turn++) {
    expect(batch.items.length).toBeLessThanOrEqual(7);
    batch = customerAttributionDayBatch(input, now, batch.cursor); items.push(...batch.items);
  }
  expect(batch.enumerationDone).toBe(true); expect(batch.waitingForDayBoundary).toBe(false);
  expect(items).toHaveLength(43); expect(new Set(items.map(item => `${item.day}:${item.source}`)).size).toBe(43);
  expect(items.slice(0, 3)).toEqual([{ day: "2026-11-11", source: "hits" }, { day: "2026-11-11", source: "visits" }, { day: "2026-11-12", source: "hits" }]);
  expect(items.filter(item => item.source === "hits").at(-1)?.day).toBe("2026-12-02");
  expect(items.filter(item => item.source === "visits").at(-1)?.day).toBe("2026-12-01");
});

it("сегодняшний день ждёт завтра, но не блокирует доступные дни другого типа", () => {
  const value = { ...input, processedObservedAt: "2026-12-03T08:00:00Z" };
  let batch = customerAttributionDayBatch(value, now); const items = [...batch.items];
  for (let turn = 0; batch.items.length && turn < 10; turn++) { batch = customerAttributionDayBatch(value, now, batch.cursor); items.push(...batch.items); }
  expect(batch.enumerationDone).toBe(false); expect(batch.waitingForDayBoundary).toBe(true);
  expect(batch.cursor).toEqual({ hits: "2026-12-03", visits: null });
  expect(items.some(item => item.day === "2026-12-03")).toBe(false);
  expect(items.filter(item => item.source === "visits")).toHaveLength(21);
  const tomorrow = customerAttributionDayBatch(value, new Date("2026-12-04T00:00:00Z"), batch.cursor);
  expect(tomorrow.items).toEqual([{ day: "2026-12-03", source: "hits" }]); expect(tomorrow.enumerationDone).toBe(true);
  expect(tomorrow.period).toEqual(batch.period);
});

it("не теряет 29 февраля и не создаёт несуществующие календарные даты", () => {
  const value = { paidAt: "2024-02-29T12:00:00Z", permittedAt: "2024-03-01T10:00:00Z", providerCreatedAt: "2024-03-01T10:00:00Z", processedObservedAt: "2024-03-01T11:00:00Z", timeZone: "UTC" };
  const batch = customerAttributionDayBatch(value, new Date("2024-03-02T00:00:00Z"), { hits: "2024-02-28", visits: "2024-02-28" });
  expect(batch.items).toEqual([{ day: "2024-02-28", source: "hits" }, { day: "2024-02-28", source: "visits" }, { day: "2024-02-29", source: "hits" }, { day: "2024-02-29", source: "visits" }, { day: "2024-03-01", source: "hits" }]);
});

it("21 сутки остаются абсолютным временем при осеннем переводе часов", () => {
  const value = { paidAt: "2026-11-01T06:15:00Z", permittedAt: "2026-11-02T05:30:00Z", providerCreatedAt: "2026-11-02T05:30:00Z", processedObservedAt: "2026-11-02T05:31:00Z", timeZone: "America/New_York" };
  const period = customerAttributionPeriod(value, new Date("2026-11-03T06:00:00Z"));
  expect(period).toMatchObject({ earliestVisitAt: "2026-10-12T05:29:00.000Z", visits: { from: "2026-10-12", to: "2026-11-01" }, hits: { from: "2026-10-12", to: "2026-11-02" } });
  const batch = customerAttributionDayBatch(value, new Date("2026-11-03T06:00:00Z"), { hits: "2026-10-31", visits: "2026-10-31" });
  expect(batch.items).toHaveLength(5); expect(batch.enumerationDone).toBe(true);
});

it("не строит весь многолетний период вместо ограниченной порции", () => {
  const value = { ...input, paidAt: "2000-01-01T10:00:00Z", permittedAt: "2000-01-02T12:00:00Z", providerCreatedAt: "2000-01-02T12:00:00Z" };
  const batch = customerAttributionDayBatch(value, now);
  expect(batch.items).toHaveLength(7); expect(batch.enumerationDone).toBe(false);
  expect(batch.period.hits).toEqual({ from: "1999-12-12", to: "2026-12-02" });
});

it("одинаковые моменты с другим смещением дают тот же план и не меняют вход", () => {
  const value = { ...input, paidAt: "2026-12-01T15:00:00+05:00" }, saved = structuredClone(value);
  expect(customerAttributionPeriod(value, now)).toEqual(customerAttributionPeriod(input, now));
  customerAttributionDayBatch(value, now); expect(value).toEqual(saved);
});

it.each([
  { change: { timeZone: "Unknown/Zone" } }, { change: { timeZone: "" } },
  { change: { paidAt: "2026-12-01T10:00:00" } }, { change: { paidAt: "2026-02-30T10:00:00Z" } },
  { change: { paidAt: "2026-12-02T13:00:00Z" } }, { change: { processedObservedAt: "2026-12-02T11:59:59Z" } },
  { change: { processedObservedAt: "2026-12-04T00:00:00Z" } },
  { change: { providerCreatedAt: "2026-12-02T11:58:59.999Z" } }, { change: { providerCreatedAt: "2026-12-02T12:02:00.001Z" } },
  { change: { paidAt: "1970-01-01T00:00:00Z" } }, { change: { extra: "untrusted" } },
])("отклоняет неверный контекст $change", ({ change }) => { expect(() => customerAttributionPeriod({ ...input, ...change }, now)).toThrow(); });

it.each([
  { cursor: { hits: "2026-11-10", visits: "2026-11-11" } },
  { cursor: { hits: "2026-12-03", visits: null } },
  { cursor: { hits: null, visits: "2026-12-02" } },
  { cursor: { hits: "2026-02-30", visits: null } },
  { cursor: { hits: null } }, { cursor: { hits: null, visits: null, extra: true } },
])("отклоняет неверный внутренний курсор $cursor", ({ cursor }) => { expect(() => customerAttributionDayBatch(input, now, cursor)).toThrow(); });

it("не выдаёт дни для непригодного периода и отвергает недействующие часы", () => {
  const batch = customerAttributionDayBatch({ ...input, paidAt: "2026-11-01T00:00:00Z" }, now);
  expect(batch.period.kind).toBe("outside_window"); expect(batch.items).toEqual([]);
  expect(() => customerAttributionPeriod(input, new Date("invalid"))).toThrow();
});
