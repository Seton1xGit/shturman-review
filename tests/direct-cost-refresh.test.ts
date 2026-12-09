import { describe, expect, it, vi } from "vitest";
import { DirectClient } from "../src/server/integrations/yandex-direct";
import { DirectCostReport } from "../src/server/integrations/direct-cost-report";

const input = { campaignIds: [3, 5], currency: "RUB", startsOn: "2026-11-17", endsOn: "2026-11-18" };
const firstCycle = "cd10f0ac-831c-4d4c-8565-eca64ec59163";
const nextCycle = "d72cf226-903b-4d02-90f4-625dbef17c97";
const now = () => new Date("2026-11-18T12:00:00Z");
const ready = () => new Response("Impressions\tClicks\tCost\n4\t2\t1230000\n");
function fixture() {
  const fetcher = vi.fn<typeof fetch>(async () => ready());
  const makeReport = () => new DirectCostReport(new DirectClient({ token: "fixture-token", fetcher }), now);
  return { fetcher, makeReport, report: makeReport() };
}

describe("Сохранённый номер обновления расходов", () => {
  it("даёт новое имя новому обновлению того же периода", async () => {
    const { report } = fixture();
    const first = await report.read(input, firstCycle);
    const next = await report.read(input, nextCycle);
    expect(first.reportName).not.toBe(next.reportName);
    expect(first).toMatchObject({ status: "ready", totals: { costKopecks: "123" }, preliminary: true, canReleaseBudget: false });
    expect(next).toMatchObject({ status: "ready", totals: { costKopecks: "123" }, preliminary: true, canReleaseBudget: false });
  });

  it("сохраняет имя при восстановлении клиента и перестановке кампаний", async () => {
    const { report, makeReport } = fixture();
    const first = await report.read(input, firstCycle);
    const retry = await makeReport().read({ ...input, campaignIds: [5, 3] }, firstCycle);
    expect(retry).toEqual(first);
  });

  it("не смешивает прежний вызов без номера с явным обновлением", async () => {
    const { report } = fixture();
    const legacy = await report.read(input);
    const explicit = await report.read(input, firstCycle);
    expect(explicit.reportName).not.toBe(legacy.reportName);
    expect(await report.read(input)).toEqual(legacy);
  });

  it("приводит регистр одного номера к единому имени", async () => {
    const { report } = fixture();
    expect(await report.read(input, firstCycle.toUpperCase())).toEqual(await report.read(input, firstCycle));
  });

  it("сохраняет все параметры между очередью, ожиданием и ответом", async () => {
    const { report, fetcher } = fixture();
    fetcher.mockImplementationOnce(async () => new Response(null, { status: 201, headers: { retryIn: "17" } }));
    fetcher.mockImplementationOnce(async () => new Response(null, { status: 202, headers: { retryIn: "23" } }));
    const first = await report.read(input, firstCycle);
    const second = await report.read(input, firstCycle);
    const third = await report.read(input, firstCycle);
    expect(first).toMatchObject({ status: "pending", retryAfterSeconds: 17 });
    expect(second).toMatchObject({ status: "pending", retryAfterSeconds: 23 });
    expect(first).not.toHaveProperty("totals");
    expect(second).not.toHaveProperty("totals");
    expect(third).toMatchObject({ status: "ready", reportName: first.reportName });
    expect(second.reportName).toBe(first.reportName);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(new Set(fetcher.mock.calls.map(([, options]) => options!.body)).size).toBe(1);
  });

  it("включает даты и набор кампаний в имя даже при одинаковом номере", async () => {
    const { report } = fixture();
    const names = await Promise.all([input, { ...input, startsOn: "2026-11-16" }, { ...input, campaignIds: [3] }]
      .map(async request => (await report.read(request, firstCycle)).reportName));
    expect(new Set(names).size).toBe(3);
  });

  it.each([null, "", "new", "../report", "x".repeat(200), 1, {}, [], true].map(invalid => ({ invalid })))("отвергает неверный номер до запроса: $invalid", async ({ invalid }) => {
    const { report, fetcher } = fixture();
    await expect(report.read(input, invalid)).rejects.toThrow("Нужен сохранённый номер обновления отчёта.");
    expect(fetcher).not.toHaveBeenCalled();
  });
});
