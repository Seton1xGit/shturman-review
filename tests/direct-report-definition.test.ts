import { describe, expect, it, vi } from "vitest";
import * as reports from "../src/server/integrations/direct-cost-report";
import { DirectClient } from "../src/server/integrations/yandex-direct";

const input = { campaignIds: [5, 3], currency: "RUB", startsOn: "2026-11-17", endsOn: "2026-11-18" };
const cycleId = "cd10f0ac-831c-4d4c-8565-eca64ec59163";
const now = new Date("2026-11-18T12:00:00Z");

describe("Неизменная полная спецификация отчёта", () => {
  it("готовит полное тело и формат денег без сетевого запроса", () => {
    const saved = reports.prepareDirectCostReportRequest(input, cycleId, now);
    expect(saved.version).toBe(1);
    expect(saved.cycleId).toBe(cycleId);
    expect(saved.request).toEqual({ ...input, campaignIds: [3, 5] });
    expect(saved.params).toEqual({
      SelectionCriteria: { DateFrom: input.startsOn, DateTo: input.endsOn, Filter: [{ Field: "CampaignId", Operator: "IN", Values: ["3", "5"] }] },
      FieldNames: ["Impressions", "Clicks", "Cost"], ReportType: "CUSTOM_REPORT", DateRangeType: "CUSTOM_DATE",
      Format: "TSV", IncludeVAT: "YES", IncludeSubscriptionDiscount: "YES", ReportName: expect.stringMatching(/^shturman-cost-v1-[a-f0-9]{32}$/),
    });
    expect(saved.transport).toEqual({
      version: 1, endpoint: "https://api.direct.yandex.com/json/v5/reports",
      headers: { processingMode: "auto", returnMoneyInMicros: "true", skipReportHeader: "true", skipReportSummary: "true" },
    });
  });

  it("повторяет одно тело после восстановления JSON и нового клиента до готовности", async () => {
    const saved = reports.prepareDirectCostReportRequest(input, cycleId, now);
    const restored = JSON.parse(JSON.stringify(saved));
    restored.params = Object.fromEntries(Object.entries(restored.params).reverse());
    const responses = [new Response(null, { status: 201, headers: { retryIn: "4" } }), new Response(null, { status: 202, headers: { retryIn: "7" } }), new Response("Impressions\tClicks\tCost\n4\t2\t1230000\n")];
    const fetcher = vi.fn<typeof fetch>(async () => responses.shift()!);
    const makeReport = () => new reports.DirectCostReport(new DirectClient({ token: "fixture-token", fetcher }), () => new Date("2026-11-19T12:00:00Z"));
    expect(await makeReport().readSaved(restored)).toMatchObject({ status: "pending", retryAfterSeconds: 4, reportName: saved.params.ReportName });
    expect(await makeReport().readSaved(restored)).toMatchObject({ status: "pending", retryAfterSeconds: 7, reportName: saved.params.ReportName });
    expect(await makeReport().readSaved(restored)).toMatchObject({ status: "ready", totals: { impressions: "4", clicks: "2", costMicros: "1230000", costKopecks: "123" }, canReleaseBudget: false });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(new Set(fetcher.mock.calls.map(([, options]) => options?.body))).toEqual(new Set([JSON.stringify({ params: saved.params })]));
    for (const [url, options] of fetcher.mock.calls) {
      expect(url).toBe(saved.transport.endpoint);
      const headers = new Headers(options?.headers);
      for (const [name, value] of Object.entries(saved.transport.headers)) expect(headers.get(name)).toBe(value);
    }
  });

  it.each(["version", "name", "tax", "units", "filter", "extra"])("отвергает изменённый контракт до сети: %s", async kind => {
    const saved = reports.prepareDirectCostReportRequest(input, cycleId, now);
    const altered = structuredClone(saved) as unknown as Record<string, unknown>;
    const params = altered.params as Record<string, unknown>;
    if (kind === "version") altered.version = 2;
    if (kind === "name") params.ReportName = "another-report";
    if (kind === "tax") params.IncludeVAT = "NO";
    if (kind === "units") ((altered.transport as Record<string, unknown>).headers as Record<string, unknown>).returnMoneyInMicros = "false";
    if (kind === "filter") params.SelectionCriteria = { DateFrom: input.startsOn, DateTo: input.endsOn, Filter: [] };
    if (kind === "extra") altered.arbitrary = true;
    const fetcher = vi.fn<typeof fetch>(async () => { throw Error("Network must not be reached"); });
    const api = new reports.DirectCostReport(new DirectClient({ token: "fixture-token", fetcher }), () => now);
    await expect(api.readSaved(altered)).rejects.toThrow("Сохранённый запрос отчёта");
    expect(fetcher).not.toHaveBeenCalled();
  });
});
