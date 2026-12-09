import { describe, expect, it, vi } from "vitest";
import { DirectClient, DirectError } from "../src/server/integrations/yandex-direct";
import { DirectCostReport } from "../src/server/integrations/direct-cost-report";

const now = () => new Date("2026-11-18T12:00:00Z");
const input = { campaignIds: [716398442], currency: "RUB", startsOn: "2026-11-17", endsOn: "2026-11-18" };
const header = "Impressions\tClicks\tCost";
function fixture(body = `${header}\n10\t2\t1230000\n`, status = 200) {
  const fetcher = vi.fn<typeof fetch>(async () => new Response(body, { status }));
  return { fetcher, report: new DirectCostReport(new DirectClient({ token: "fixture-token", fetcher }), now) };
}

describe("Общий расход Директа без суммирования округлённых строк", () => {
  it("запрашивает только выбранные кампании, общий итог, НДС и учёт абонемента", async () => {
    const { report, fetcher } = fixture();
    const result = await report.read(input);
    expect(result).toMatchObject({ status: "ready", currency: "RUB", timeZone: "Europe/Moscow", empty: false, preliminary: true, canReleaseBudget: false, includesVAT: true, includesSubscriptionDiscount: true, totals: { impressions: "10", clicks: "2", costMicros: "1230000", costKopecks: "123" } });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, options] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://api.direct.yandex.com/json/v5/reports");
    const params = JSON.parse(String(options!.body)).params;
    expect(params).toEqual({ SelectionCriteria: { DateFrom: "2026-11-17", DateTo: "2026-11-18", Filter: [{ Field: "CampaignId", Operator: "IN", Values: ["716398442"] }] }, FieldNames: ["Impressions", "Clicks", "Cost"], ReportName: expect.stringMatching(/^shturman-cost-v1-[a-f0-9]{32}$/), ReportType: "CUSTOM_REPORT", DateRangeType: "CUSTOM_DATE", Format: "TSV", IncludeVAT: "YES", IncludeSubscriptionDiscount: "YES" });
    const headers = new Headers(options!.headers);
    expect(headers.get("returnMoneyInMicros")).toBe("true");
    expect(headers.get("skipReportHeader")).toBe("true");
    expect(headers.get("skipReportSummary")).toBe("true");
    expect(headers.get("skipColumnHeader")).toBeNull();
  });
  it.each([header, `${header}\n`, `${header}\r\n`])("отличает настоящий пустой ответ от отсутствующего ответа: %j", async body => {
    const { report } = fixture(body);
    expect(await report.read(input)).toMatchObject({ status: "ready", empty: true, totals: { impressions: "0", clicks: "0", costMicros: "0", costKopecks: "0" } });
  });
  it.each([201, 202])("ответ %i не превращается в нулевые расходы и не опрашивается циклом", async status => {
    const { report, fetcher } = fixture("", status);
    const result = await report.read(input);
    expect(result).toMatchObject({ status: "pending", retryAfterSeconds: 10 });
    expect(result).not.toHaveProperty("totals");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("сохраняет рекомендованную задержку и одно имя при повторном чтении", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 201, headers: { retryIn: "17" } }));
    const report = new DirectCostReport(new DirectClient({ token: "fixture-token", fetcher }), now);
    const first = await report.read({ ...input, campaignIds: [5, 3] });
    const second = await report.read({ ...input, campaignIds: [3, 5] });
    expect(first).toEqual(second); expect(first).toMatchObject({ retryAfterSeconds: 17 });
    const params = JSON.parse(String(fetcher.mock.calls[0]![1]!.body)).params;
    expect(params.SelectionCriteria.Filter[0].Values).toEqual(["3", "5"]);
  });
  it("меняет имя при изменении периода или кампаний", async () => {
    const { report } = fixture();
    const names = await Promise.all([input, { ...input, startsOn: "2026-11-16" }, { ...input, campaignIds: [5] }].map(async request => (await report.read(request)).reportName));
    expect(new Set(names).size).toBe(3);
  });
  it("разбирает длинные целые значения без потери точности", async () => {
    const { report } = fixture(`${header}\n9223372036854775807\t9007199254740993\t9223372036854770000\n`);
    expect(await report.read(input)).toMatchObject({ totals: { impressions: "9223372036854775807", clicks: "9007199254740993", costMicros: "9223372036854770000", costKopecks: "922337203685477" } });
  });
  it("читает обычные строки Windows без изменения значений", async () => {
    const { report } = fixture(`${header}\r\n10\t2\t10000\r\n`);
    expect(await report.read(input)).toMatchObject({ totals: { costKopecks: "1" } });
  });
  it.each([
    "", "\n", "<html>error</html>", "Clicks\tCost", `${header}\n\n`, `${header}\n0\t0`,
    `${header}\n0\t0\t0\textra`, `${header}\n0\t0\t0\n0\t0\t0`,
    `${header}\n0\t0\t0\nTotal rows: 1`, `${header}\n0\t0\t0\n\n`,
    `${header}\n1.5\t0\t0`, `${header}\n1\t-1\t0`, `${header}\n1\t0\t-10000`,
    `${header}\n1\t0\t10001`, `${header}\n1\t0\t1.23`, `${header}\n1\t0\t1e6`,
    `${header}\n1\t0\t 10000`, `${header}\n1\t0\t010000`, `${header}\n1\t0\t9223372036854780000`,
    `${header}\n9223372036854775808\t0\t0`, "x".repeat(4097),
  ])("отвергает повреждённый или неоднозначный итог %j", async body => {
    const { report } = fixture(body);
    await expect(report.read(input)).rejects.toBeInstanceOf(DirectError);
  });
  it.each([
    { campaignIds: [] }, { campaignIds: [1, 1] }, { campaignIds: [0] }, { campaignIds: [1.5] }, { campaignIds: [Number.MAX_SAFE_INTEGER + 1] },
    { campaignIds: ["1"] }, { currency: "USD" }, { startsOn: "2026-02-30" }, { startsOn: "2026-11-19" },
    { endsOn: "2026-11-19" }, { startsOn: "2026-01-01" }, { startsOn: "2020-01-01", endsOn: "2020-01-02" },
    { taxBasisPoints: 0 }, { timeZone: "Asia/Yekaterinburg" },
  ])("не обращается к площадке при неверном запросе %j", async patch => {
    const { report, fetcher } = fixture();
    await expect(report.read({ ...input, ...patch })).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("проверяет текущую дату по Москве на границе суток", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(`${header}\n`));
    const report = new DirectCostReport(new DirectClient({ token: "fixture-token", fetcher }), () => new Date("2026-11-17T22:30:00Z"));
    expect(await report.read(input)).toMatchObject({ status: "ready", fetchedAt: "2026-11-17T22:30:00.000Z" });
  });
  it("не повторяет отчёт после ошибки площадки", async () => {
    const { report, fetcher } = fixture("", 503);
    await expect(report.read(input)).rejects.toBeInstanceOf(DirectError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
