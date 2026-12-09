import { afterEach, describe, expect, it, vi } from "vitest";
import { MetrikaOffline, offlinePaymentCsv } from "../src/server/integrations/metrika-offline";

const token = "fixture-not-a-provider-token", now = () => new Date("2026-12-01T10:00:00.000Z"), target = "shturman_first_paid_" + "a".repeat(32);
const input = { target, occurredAt: "2026-12-01T09:00:00.123Z", identifier: { type: "ClientId", value: "9007199254740993123" } };
const meta = (extra: object = {}) => ({ id: "9223372036854775807", create_time: "2026-12-01T10:00:00Z", source_quantity: 1, line_quantity: 1, comment: "Shturman123", type: "BASIC", client_id_type: "CLIENT_ID", status: "UPLOADED", ...extra });
const response = (extra: object = {}) => Response.json({ uploading: meta(extra) });
afterEach(() => vi.useRealTimers());
describe("Прямой импорт одной подтверждённой оплаты", () => {
  it("формирует ровно одну строку без округления номера и сохраняет исходные миллисекунды отдельно", () => {
    expect(offlinePaymentCsv(input, now())).toEqual({ csv: `ClientId,Target,DateTime\r\n9007199254740993123,${target},1796115600\r\n`, occurredAt: input.occurredAt, unixSeconds: "1796115600", clientIdType: "CLIENT_ID" });
    expect(offlinePaymentCsv({ ...input, identifier: { type: "Yclid", value: "1234567890123456789012345" } }, now()).csv).toContain("Yclid,Target,DateTime\r\n1234567890123456789012345,");
  });
  it.each([{ target: "bad,goal" }, { target: "=cmd" }, { target: "shturman_lead_" + "a".repeat(32) }, { occurredAt: "2026-12-01T10:00:00.001Z" }, { identifier: { type: "ClientId", value: "0" } }, { identifier: { type: "ClientId", value: "=1" } }, { identifier: { type: "ClientId", value: 9007199254740992 } }])("отвергает неправильный снимок до сети: %j", async extra => {
    const fetcher = vi.fn(); await expect(new MetrikaOffline(token, fetcher, now).upload(81, "Shturman123", { ...input, ...extra })).rejects.toThrow(); expect(fetcher).not.toHaveBeenCalled();
  });
  it("отправляет прямой multipart один раз и проверяет метаданные", async () => {
    const fetcher = vi.fn(async (_url: URL, init: RequestInit) => {
      expect(init.method).toBe("POST"); expect(init.redirect).toBe("error"); expect(init.cache).toBe("no-store");
      expect(new Headers(init.headers).get("Authorization")).toBe("OAuth " + token);
      expect(new Headers(init.headers).has("Content-Type")).toBe(false);
      const file = (init.body as FormData).get("file") as File; expect(file.name).toBe("payment.csv"); expect(await file.text()).toBe(offlinePaymentCsv(input, now()).csv);
      return response();
    });
    const result = await new MetrikaOffline(token, fetcher, now).upload(81, "Shturman123", input);
    expect(fetcher).toHaveBeenCalledTimes(1); expect(String(fetcher.mock.calls[0]![0])).toBe("https://api-metrika.yandex.net/management/v1/counter/81/offline_conversions/upload?type=BASIC&comment=Shturman123");
    expect(result.id).toBe("9223372036854775807"); expect(result.status).toBe("UPLOADED");
  });
  it("читает длинный необрамлённый номер ответа без потери точности", async () => {
    const body = JSON.stringify({ uploading: meta() }).replace('"9223372036854775807"', "9223372036854775807");
    expect((await new MetrikaOffline(token, vi.fn(async () => new Response(body)), now).upload(81, "Shturman123", input)).id).toBe("9223372036854775807");
  });
  it.each([400, 401, 403, 404, 429])("явный отказ %i не повторяется", async status => {
    const fetcher = vi.fn(async () => new Response("provider-private-details", { status, headers: { "Retry-After": "9000" } }));
    await expect(new MetrikaOffline(token, fetcher, now).upload(81, "Shturman123", input)).rejects.toMatchObject({ outcome: "rejected", status }); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([201, 202, 302, 500, 503])("неожиданный ответ %i остаётся неизвестным, без повторного POST", async status => {
    const fetcher = vi.fn(async () => new Response("private-" + token, { status }));
    const error = await new MetrikaOffline(token, fetcher, now).upload(81, "Shturman123", input).catch(error => error);
    expect(error.outcome).toBe("unknown"); expect(String(error)).not.toContain(token); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([{ comment: "other" }, { type: "CALLS" }, { client_id_type: "YCLID" }, { source_quantity: 2 }, { line_quantity: 2 }])("не принимает неподходящий успешный ответ: %j", async extra => {
    await expect(new MetrikaOffline(token, vi.fn(async () => response(extra)), now).upload(81, "Shturman123", input)).rejects.toMatchObject({ outcome: "unknown" });
  });
  it("зависшее чтение тела прерывается по общему времени; отмена потока не блокирует результат", async () => {
    vi.useFakeTimers(); const cancel = vi.fn(() => new Promise<void>(() => {})), fetcher = vi.fn(async () => new Response(new ReadableStream({ cancel })));
    const result = new MetrikaOffline(token, fetcher, now).upload(81, "Shturman123", input).catch(error => error);
    await vi.advanceTimersByTimeAsync(15001); expect((await result).outcome).toBe("unknown"); expect(cancel).toHaveBeenCalled(); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("зависший fetch и сетевой разрыв имеют неизвестный исход", async () => {
    vi.useFakeTimers(); const pending = new MetrikaOffline(token, vi.fn(() => new Promise<Response>(() => {})), now).upload(81, "Shturman123", input).catch(error => error);
    await vi.advanceTimersByTimeAsync(15001); expect((await pending).outcome).toBe("unknown");
    await expect(new MetrikaOffline(token, vi.fn(async () => { throw Error(token); }), now).upload(81, "Shturman123", input)).rejects.toMatchObject({ outcome: "unknown" });
  });
  it("ограничивает тело по длине и фактически полученным байтам, отвергает плохой UTF-8/JSON", async () => {
    for (const body of [new Response("{}", { headers: { "Content-Length": "1048577" } }), new Response("x".repeat(1048577)), new Response(new Uint8Array([0xff])), new Response("not-json")]) {
      await expect(new MetrikaOffline(token, vi.fn(async () => body), now).upload(81, "Shturman123", input)).rejects.toMatchObject({ outcome: "unknown" });
    }
  });
  it("список начинается с нуля, ограничивает страницу и не делает вывода об отсутствии загрузки", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ uploadings: [] })), client = new MetrikaOffline(token, fetcher, now);
    expect(await client.page(81, { offset: 0, limit: 25 })).toEqual({ uploadings: [], offset: 0, limit: 25, nextOffset: null });
    const url = new URL(String(fetcher.mock.calls[0]![0])); expect(url.pathname).toBe("/management/v1/counter/81/offline_conversions/uploadings"); expect(url.searchParams.get("offset")).toBe("0");
    await expect(client.page(81, { offset: 0, limit: 101 })).rejects.toThrow(); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("проверяет номер отдельной загрузки и уникальность номеров страницы", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => response({ id: 12 })), client = new MetrikaOffline(token, fetcher, now);
    await expect(client.get(81, "13")).rejects.toMatchObject({ code: "invalid_response" });
    expect(new URL(String(fetcher.mock.calls[0]![0])).pathname).toBe("/management/v1/counter/81/offline_conversions/uploading/13");
    await expect(new MetrikaOffline(token, vi.fn(async () => Response.json({ uploadings: [meta(), meta()] })), now).page(81, { offset: 0, limit: 25 })).rejects.toMatchObject({ code: "invalid_response" });
  });
});
