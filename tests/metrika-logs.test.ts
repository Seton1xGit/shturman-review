import { afterEach, describe, expect, it, vi } from "vitest";
import { MetrikaLogs, metrikaLogPlan } from "../src/server/integrations/metrika-logs";
import { UnknownMetrikaMutationError } from "../src/server/integrations/metrika-management";

const token = "a".repeat(40), now = () => new Date("2026-12-02T10:00:00Z");
const plan = { day: "2026-12-01", timeZone: "Europe/Moscow", source: "hits" as const };
const fields = ["ym:pv:counterID", "ym:pv:watchID", "ym:pv:visitID", "ym:pv:clientID", "ym:pv:dateTime", "ym:pv:offlineUploadingID", "ym:pv:goalsID"];
const record = (extra: Record<string, unknown> = {}) => ({ request_id: "9007199254740993", counter_id: 123, source: "hits", date1: plan.day, date2: plan.day, fields, attribution: "AUTOMATIC", status: "created", size: 0, parts: [], ...extra });
const identity = { counterId: 123, requestId: "9007199254740993", ...plan };
const json = (extra: Record<string, unknown> = {}) => Response.json({ log_request: record(extra) });
afterEach(() => vi.useRealTimers());

describe("Прямые ограниченные выгрузки событий Метрики", () => {
  it("фиксирует один прошедший день и поля событий", () => {
    expect(metrikaLogPlan(plan, now())).toEqual({ ...plan, fields });
  });
  it("выбирает рекламные поля визитов с автоматической моделью", () => {
    expect(metrikaLogPlan({ ...plan, source: "visits" }, now()).fields).toEqual([
      "ym:s:counterID", "ym:s:visitID", "ym:s:clientID", "ym:s:dateTime", "ym:s:automaticDirectClickOrder", "ym:s:automaticDirectBannerGroup", "ym:s:automaticDirectClickBanner", "ym:s:goalsID",
    ]);
  });
  it.each([{ day: "2026-12-02" }, { day: "2026-02-30" }, { day: "2027-01-01" }, { timeZone: "Unknown/Zone" }, { source: "all" }, { fields: ["ym:pv:URL"] }])("отклоняет недопустимый план %j до сети", async extra => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(new MetrikaLogs(token, fetcher, now).create(123, { ...plan, ...extra })).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("учитывает сегодняшний день именно в часовом поясе счётчика", () => {
    expect(() => metrikaLogPlan(plan, new Date("2026-12-01T22:00:00Z"))).not.toThrow();
    expect(() => metrikaLogPlan({ ...plan, timeZone: "America/New_York" }, new Date("2026-12-01T22:00:00Z"))).toThrow();
  });
  it("до создания проверяет квоту, затем отправляет один POST", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ log_request_evaluation: { possible: true, max_possible_day_quantity: 1 } })).mockResolvedValueOnce(json());
    expect(await new MetrikaLogs(token, fetcher, now).create(123, plan)).toEqual(expect.objectContaining(identity));
    expect(fetcher).toHaveBeenCalledTimes(2);
    const first = new URL(String(fetcher.mock.calls[0]![0])), second = new URL(String(fetcher.mock.calls[1]![0]));
    expect(first.pathname).toBe("/management/v1/counter/123/logrequests/evaluate");
    expect(first.searchParams.get("fields")).toBe(fields.join(","));
    expect(second.pathname).toBe("/management/v1/counter/123/logrequests");
    expect(second.searchParams.get("attribution")).toBe("AUTOMATIC");
    expect(second.searchParams.get("date1")).toBe(plan.day);
    expect(second.searchParams.get("date2")).toBe(plan.day);
    expect(fetcher.mock.calls[1]![1]).toEqual(expect.objectContaining({ method: "POST", redirect: "error", cache: "no-store" }));
  });
  it("при запрете квоты не создаёт запрос", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ log_request_evaluation: { possible: false, max_possible_day_quantity: 0 } }));
    await expect(new MetrikaLogs(token, fetcher, now).create(123, plan)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([{ counter_id: 124 }, { request_id: "2" }, { source: "visits" }, { date1: "2026-11-30" }, { date2: "2026-12-02" }, { attribution: "LAST" }, { fields: [...fields, fields[0]] }, { fields: fields.slice(1) }, { parts: [{ part_number: 0, size: 1 }, { part_number: 0, size: 1 }], size: 2 }])("отклоняет чужое или изменённое состояние %j", async extra => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json(extra));
    await expect(new MetrikaLogs(token, fetcher, now).get(identity)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("сохраняет длинный номер из JSON без округления", async () => {
    const wire = JSON.stringify({ log_request: record() }).replace('"9007199254740993"', "9007199254740993");
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(wire));
    expect((await new MetrikaLogs(token, fetcher, now).get(identity)).requestId).toBe("9007199254740993");
    expect(String(fetcher.mock.calls[0]![0])).toContain("/logrequest/9007199254740993");
  });
  it("не повторяет создание после потерянного ответа", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ log_request_evaluation: { possible: true, max_possible_day_quantity: 1 } })).mockRejectedValueOnce(new Error("private provider details"));
    await expect(new MetrikaLogs(token, fetcher, now).create(123, plan)).rejects.toBeInstanceOf(UnknownMetrikaMutationError);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("проверяет готовое состояние перед скачиванием известной части", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ status: "processed", size: 4, parts: [{ part_number: 0, size: 4 }] })).mockResolvedValueOnce(new Response("a\tb\n"));
    const result = await new MetrikaLogs(token, fetcher, now).download(identity, 0);
    expect(result.text).toBe("a\tb\n");
    expect(result.bytes).toBe(4);
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(String(fetcher.mock.calls[1]![0])).toContain("/logrequest/9007199254740993/part/0/download");
  });
  it.each(["created", "canceled", "processing_failed", "cleaned_by_user", "awaiting_retry"])('не скачивает при статусе "%s"', async status => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ status }));
    await expect(new MetrikaLogs(token, fetcher, now).download(identity, 0)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("не запрашивает неизвестную часть", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ status: "processed", size: 4, parts: [{ part_number: 0, size: 4 }] }));
    await expect(new MetrikaLogs(token, fetcher, now).download(identity, 1)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("отклоняет несовпадающий размер скачанной части", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ status: "processed", size: 4, parts: [{ part_number: 0, size: 4 }] })).mockResolvedValueOnce(new Response("short"));
    await expect(new MetrikaLogs(token, fetcher, now).download(identity, 0)).rejects.toThrow();
  });
  it("не очищает выгрузку без подтверждения сохранения всех частей", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ status: "processed", size: 4, parts: [{ part_number: 0, size: 4 }] }));
    await expect(new MetrikaLogs(token, fetcher, now).clean(identity, [])).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("очищает только известный запрос с полным сохранённым перечнем частей", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ status: "processed", size: 4, parts: [{ part_number: 0, size: 4 }] })).mockResolvedValueOnce(json({ status: "cleaned_by_user" }));
    expect((await new MetrikaLogs(token, fetcher, now).clean(identity, [{ partNumber: 0, bytes: 4, sha256: "a".repeat(64) }])).status).toBe("cleaned_by_user");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(String(fetcher.mock.calls[1]![0])).toContain("/logrequest/9007199254740993/clean");
  });
  it("ограничивает время чтения файла, включая зависшее тело", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ status: "processed", size: 4, parts: [{ part_number: 0, size: 4 }] })).mockResolvedValueOnce(new Response(new ReadableStream({ start() {}, cancel: () => new Promise(() => {}) })));
    const pending = new MetrikaLogs(token, fetcher, now).download(identity, 0);
    const check = expect(pending).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(15001);
    await check;
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
