import { expect, it, vi } from "vitest";
import { MetrikaLogs } from "../src/server/integrations/metrika-logs";

it("принимает оценку квоты с реальным большим расчётным числом дней", async () => {
  // Safe numeric/boolean subset of the actual technical counter response, 2026-12-02.
  const wire = { log_request_evaluation: { possible: true, expected_size: 1, max_possible_day_quantity: 19451844, log_request_sum_max_size: 10737418240, log_request_sum_size: 0 } };
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(wire));
  const api = new MetrikaLogs("a".repeat(40), fetcher, () => new Date("2026-12-02T10:00:00Z"));
  await expect(api.evaluate(123, { day: "2026-11-18", timeZone: "Europe/Moscow", source: "hits" })).resolves.toEqual({ possible: true, max_possible_day_quantity: 19451844 });
  expect(fetcher).toHaveBeenCalledTimes(1);
});
