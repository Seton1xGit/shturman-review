import { expect, it, vi } from "vitest";
import { MetrikaLogs } from "../src/server/integrations/metrika-logs";

const fields = ["ym:s:counterID", "ym:s:visitID", "ym:s:clientID", "ym:s:dateTime", "ym:s:automaticDirectClickOrder", "ym:s:automaticDirectBannerGroup", "ym:s:automaticDirectClickBanner", "ym:s:goalsID"];
const plan = { day: "2026-11-18", timeZone: "Europe/Moscow", source: "visits" as const };
const identity = { counterId: 123, requestId: "456", ...plan };
const record = { request_id: 456, counter_id: 123, source: "visits", date1: plan.day, date2: plan.day, fields, status: "created", size: 0, attribution: "AUTOMATIC" };
const now = () => new Date("2026-12-02T10:00:00Z"), token = "a".repeat(40);

it("принимает настоящий формат created без поля parts", async () => {
  // Observed on the technical counter 2026-12-02; identifiers replaced, response shape preserved.
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ log_request_evaluation: { possible: true, max_possible_day_quantity: 1 } })).mockResolvedValueOnce(Response.json({ log_request: record }));
  await expect(new MetrikaLogs(token, fetcher, now).create(123, plan)).resolves.toEqual({ ...identity, status: "created", size: 0, parts: [] });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("требует явный перечень частей даже для пустого processed", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ log_request: { ...record, status: "processed" } }));
  await expect(new MetrikaLogs(token, fetcher, now).get(identity)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("отличает подтверждённую пустую готовую выгрузку от неполного ответа", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ log_request: { ...record, status: "processed", parts: [] } }));
  await expect(new MetrikaLogs(token, fetcher, now).get(identity)).resolves.toEqual({ ...identity, status: "processed", size: 0, parts: [] });
});
