import { expect, it } from "vitest";
import { economicCohortWindow, shiftCalendarDay } from "../src/server/optimization/cohort-policy";

const period = { startsOn: "2026-11-01", endsOn: "2026-11-30", timeZone: "Europe/Moscow" };
it("keeps the first two observation days and seven complete payment days out of the economic comparison", () => {
  expect(economicCohortWindow(period, new Date("2026-11-10T20:59:59Z"))).toBeNull();
  expect(economicCohortWindow(period, new Date("2026-11-10T21:00:00Z"))).toMatchObject({ startsOn: "2026-11-03", endsOn: "2026-11-03", paymentsThrough: "2026-11-10" });
});
it("does not extend the agreed period and returns no mature cohort for a short budget", () => {
  expect(economicCohortWindow(period, new Date("2026-12-10T00:00:00Z"))).toMatchObject({ endsOn: "2026-11-30", paymentsThrough: "2026-12-07" });
  expect(economicCohortWindow({ ...period, endsOn: "2026-11-02" }, new Date("2026-12-10T00:00:00Z"))).toBeNull();
});
it("uses calendar arithmetic through leap days and year changes", () => {
  expect(shiftCalendarDay("2028-02-28", 1)).toBe("2028-02-29");
  expect(shiftCalendarDay("2026-12-31", 1)).toBe("2027-01-01");
});
it.each([{ startsOn: "2026-02-30" }, { endsOn: "2026-10-31" }, { endsOn: "2027-11-30" }, { timeZone: "UTC" }])("rejects unsupported or invalid period $startsOn $endsOn $timeZone", change => {
  expect(() => economicCohortWindow({ ...period, ...change }, new Date())).toThrow();
});
