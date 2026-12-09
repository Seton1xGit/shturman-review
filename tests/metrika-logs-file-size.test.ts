import { expect, it, vi } from "vitest";
import { MetrikaLogs } from "../src/server/integrations/metrika-logs";

const fields = ["ym:s:counterID", "ym:s:visitID", "ym:s:clientID", "ym:s:dateTime", "ym:s:automaticDirectClickOrder", "ym:s:automaticDirectBannerGroup", "ym:s:automaticDirectClickBanner", "ym:s:goalsID"];
const identity = { counterId: 123, requestId: "456", day: "2026-11-18", timeZone: "Europe/Moscow", source: "visits" as const };
const data = "123\t9007199254740993\t9007199254740994\t2026-11-18 00:00:00\t0\t0\t0\t[]\n";
const text = fields.join("\t") + "\n" + data, providerBytes = Buffer.byteLength(data);
const record = { request_id: 456, counter_id: 123, source: "visits", date1: identity.day, date2: identity.day, fields, status: "processed", size: providerBytes, parts: [{ part_number: 0, size: providerBytes }], attribution: "AUTOMATIC" };
const now = () => new Date("2026-12-02T10:00:00Z"), token = "a".repeat(40);

it("отличает размер данных Метрики от размера файла с заголовком", async () => {
  // Observed behavior: provider size excludes the TSV header. Row values here are synthetic.
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ log_request: record })).mockResolvedValueOnce(new Response(text));
  const result = await new MetrikaLogs(token, fetcher, now).download(identity, 0);
  expect(result.text).toBe(text);
  expect(result.bytes).toBe(Buffer.byteLength(text));
  expect(result.providerBytes).toBe(providerBytes);
  expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
});

it("перед очисткой сверяет отдельно сохранённый размер данных и полный размер файла", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ log_request: record })).mockResolvedValueOnce(Response.json({ log_request: { ...record, status: "cleaned_by_user", size: 0, parts: [] } }));
  const receipts = [{ partNumber: 0, bytes: Buffer.byteLength(text), providerBytes, sha256: "a".repeat(64) }];
  await expect(new MetrikaLogs(token, fetcher, now).clean(identity, receipts)).resolves.toEqual(expect.objectContaining({ status: "cleaned_by_user" }));
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("не отбрасывает произвольную строку ради совпадения размеров", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ log_request: record })).mockResolvedValueOnce(new Response("unrelated header\n" + data));
  await expect(new MetrikaLogs(token, fetcher, now).download(identity, 0)).rejects.toThrow();
});
