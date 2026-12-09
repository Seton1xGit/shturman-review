import { z } from "zod";
import { todayInTimeZone } from "../campaigns/budget-plan";

export const economicCohortPolicy = { id: "first-paid-seven-calendar-days-v1", timeZone: "Europe/Moscow",
  paymentWindowDays: 7, observationDays: 2, maximumPeople: 1000 } as const;
export function shiftCalendarDay(input: string, offset: number): string {
  z.iso.date().parse(input);
  if (!Number.isSafeInteger(offset) || Math.abs(offset) > 400) throw new Error("Недопустимый сдвиг календарного дня.");
  return new Date(Date.parse(`${input}T00:00:00Z`) + offset * 86400000).toISOString().slice(0, 10);
}
export function economicCohortWindow(period: { startsOn: string; endsOn: string; timeZone: string }, now: Date) {
  const parsed = z.object({ startsOn: z.iso.date(), endsOn: z.iso.date(), timeZone: z.literal("Europe/Moscow") }).strict()
    .refine(p => p.startsOn <= p.endsOn && Date.parse(p.endsOn) - Date.parse(p.startsOn) < 90 * 86400000).parse(period);
  const startsOn = shiftCalendarDay(parsed.startsOn, economicCohortPolicy.observationDays);
  const closedThrough = shiftCalendarDay(todayInTimeZone(parsed.timeZone, now), -economicCohortPolicy.paymentWindowDays - 1);
  const endsOn = parsed.endsOn < closedThrough ? parsed.endsOn : closedThrough;
  return startsOn <= endsOn ? { policy: economicCohortPolicy.id, startsOn, endsOn, timeZone: parsed.timeZone,
    paymentsThrough: shiftCalendarDay(endsOn, economicCohortPolicy.paymentWindowDays) } : null;
}
