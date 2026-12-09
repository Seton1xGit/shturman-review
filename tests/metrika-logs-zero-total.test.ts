import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { MetrikaLogs, metrikaLogPlan } from "../src/server/integrations/metrika-logs";

const now = () => new Date("2026-12-03T08:00:00Z"), token = "fixture-zero-total";
const identity = { counterId: 123, requestId: "456", day: "2026-11-18", timeZone: "Europe/Moscow", source: "hits" as const };
const fields = metrikaLogPlan({ day: identity.day, timeZone: identity.timeZone, source: identity.source }, now()).fields;
const text = fields.join("\t") + "\n" + [123, "101", "201", "301", identity.day + " 10:00:00", 0, "[]"].join("\t") + "\n";
const bytes = Buffer.byteLength(text), providerBytes = Buffer.byteLength(text.slice(text.indexOf("\n") + 1));
const record = (extra: Record<string, unknown> = {}) => ({ request_id: 456, counter_id: 123, source: "hits", date1: identity.day, date2: identity.day, fields, attribution: "AUTOMATIC", status: "processed", size: 0, parts: [{ part_number: 0, size: providerBytes }], ...extra });
const json = (extra: Record<string, unknown> = {}) => Response.json({ log_request: record(extra) });

it("нулевой общий размер не теряет непустую часть и сохраняет исходное значение", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json());
  await expect(new MetrikaLogs(token, fetcher, now).get(identity)).resolves.toEqual({ ...identity, status: "processed", size: providerBytes, reportedSize: 0, parts: [{ partNumber: 0, bytes: providerBytes }] });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("скачивает и проверяет все фактические байты части при нулевом общем размере", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json()).mockResolvedValueOnce(new Response(text));
  await expect(new MetrikaLogs(token, fetcher, now).download(identity, 0)).resolves.toEqual({ partNumber: 0, bytes, providerBytes, text, sha256: createHash("sha256").update(text).digest("hex") });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("не очищает запрос, если сохранённая часть отличается от заявленного размера части", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json());
  await expect(new MetrikaLogs(token, fetcher, now).clean(identity, [{ partNumber: 0, bytes, providerBytes: providerBytes + 1, sha256: createHash("sha256").update(text).digest("hex") }])).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls.every(([, options]) => options?.method === "GET")).toBe(true);
});

it("нулевой итог не разрешает повреждённое тело скачанной части", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json()).mockResolvedValueOnce(new Response(text + "x"));
  await expect(new MetrikaLogs(token, fetcher, now).download(identity, 0)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("правильный пустой ответ остаётся пустым без дополнительного значения", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ parts: [] }));
  await expect(new MetrikaLogs(token, fetcher, now).get(identity)).resolves.toEqual({ ...identity, status: "processed", size: 0, parts: [] });
});

it.each([
  { name: "ненулевое противоречие", extra: { size: providerBytes + 1 } },
  { name: "сумма больше 16 МиБ", extra: { parts: [{ part_number: 0, size: 8388608 }, { part_number: 1, size: 8388608 }, { part_number: 2, size: 1 }] } },
  { name: "часть больше 8 МиБ", extra: { parts: [{ part_number: 0, size: 8388609 }] } },
  { name: "нет списка частей", extra: { parts: undefined } },
  { name: "повтор части", extra: { parts: [{ part_number: 0, size: 1 }, { part_number: 0, size: 1 }] } },
])("отказывает без скачивания: $name", async ({ extra }) => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json(extra));
  await expect(new MetrikaLogs(token, fetcher, now).get(identity)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(1);
});
