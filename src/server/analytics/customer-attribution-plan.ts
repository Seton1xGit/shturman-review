import { z } from "zod";
import { DomainError } from "../errors";

const timestamp = z.iso.datetime({ offset: true });
const inputSchema = z.object({ paidAt: timestamp, permittedAt: timestamp, providerCreatedAt: timestamp, processedObservedAt: timestamp, timeZone: z.string().min(1).max(100) }).strict();
const cursorSchema = z.object({ hits: z.iso.date().nullable(), visits: z.iso.date().nullable() }).strict();
const dayMs = 86400000;
type Source = "hits" | "visits";
const sources: Source[] = ["hits", "visits"];

function clock(now: Date) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime()) || now.getUTCFullYear() < 1970 || now.getUTCFullYear() > 9999) throw new DomainError("Не удалось определить время проверки.");
  return now.getTime();
}
function calendar(time: number, timeZone: string) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(time));
    const value = (type: string) => parts.find(part => part.type === type)!.value;
    return `${value("year").padStart(4, "0")}-${value("month")}-${value("day")}`;
  } catch { throw new DomainError("Укажите действующий часовой пояс счётчика."); }
}
// UTC is used only as a representation of a calendar date, not as the counter's local midnight.
function shiftDay(day: string, amount: number) {
  return new Date(Date.parse(day + "T00:00:00Z") + amount * dayMs).toISOString().slice(0, 10);
}

/** Candidate dates only: this does not prove a payment, complete snapshots, or advertising attribution. */
export function customerAttributionPeriod(input: unknown, now: Date) {
  const data = inputSchema.parse(input), current = clock(now);
  const paid = Date.parse(data.paidAt), permitted = Date.parse(data.permittedAt), created = Date.parse(data.providerCreatedAt), observed = Date.parse(data.processedObservedAt);
  if (![paid, permitted, created, observed].every(time => Number.isFinite(time) && time > 0) || paid > permitted || observed < permitted || paid > current || permitted > current || observed > current || created < permitted - 60000 || created > permitted + 120000) throw new DomainError("Даты оплаты и её передачи требуют проверки.");
  const earliest = Math.min(created, permitted - 60000) - 21 * dayMs;
  const from = calendar(earliest, data.timeZone), paidDay = calendar(paid, data.timeZone), observedDay = calendar(observed, data.timeZone);
  const context = { version: 1 as const, timeZone: data.timeZone, paidAt: new Date(paid).toISOString(), permittedAt: new Date(permitted).toISOString(), providerCreatedAt: new Date(created).toISOString(), processedObservedAt: new Date(observed).toISOString(), earliestVisitAt: new Date(earliest).toISOString() };
  if (paid < earliest) return { ...context, kind: "outside_window" as const, hits: null, visits: null };
  return { ...context, kind: "candidate" as const, hits: { from, to: observedDay }, visits: { from, to: paidDay } };
}

/** Enumerates at most seven requests; exhausted cursors are not evidence of downloaded data. */
export function customerAttributionDayBatch(input: unknown, now: Date, cursor?: unknown) {
  const period = customerAttributionPeriod(input, now);
  const next = cursor === undefined ? { hits: period.hits?.from ?? null, visits: period.visits?.from ?? null } : cursorSchema.parse(cursor);
  for (const source of sources) {
    const interval = period[source], day = next[source];
    if (day !== null && (!interval || day < interval.from || day > interval.to)) throw new DomainError("Продолжение проверки не относится к её периоду.");
  }
  const yesterday = shiftDay(calendar(clock(now), period.timeZone), -1);
  const items: Array<{ day: string; source: Source }> = [];
  while (items.length < 7) {
    let selected: Source | undefined;
    for (const source of sources) {
      const day = next[source];
      if (day !== null && day <= yesterday && (selected === undefined || day < next[selected]!)) selected = source;
    }
    if (selected === undefined) break;
    const day = next[selected]!, interval = period[selected]!;
    items.push({ day, source: selected });
    next[selected] = day === interval.to ? null : shiftDay(day, 1);
  }
  return { period, items, cursor: next, enumerationDone: sources.every(source => next[source] === null), waitingForDayBoundary: sources.some(source => next[source] !== null && next[source]! > yesterday) };
}
