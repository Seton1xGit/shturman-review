import { afterEach, describe, expect, it, vi } from "vitest";
import { metrikaTransferJson, metrikaTransferText } from "../src/server/integrations/metrika-transfer-http";
import { MetrikaMutationRejected, UnknownMetrikaMutationError } from "../src/server/integrations/metrika-management";
import { MetrikaError } from "../src/server/integrations/metrika";

const token = "a".repeat(40), path = "/management/v1/counter/123/logrequest/456/part/0/download";
afterEach(() => vi.useRealTimers());
describe("Ограничения сетевого чтения выгрузок", () => {
  it.each(["https://evil.example/secret", "/management/v1/counter/123/logrequests/../other", "/management/v1/counter/123/logrequest/456/cancel", "/management/v1/counter/123/logrequest/456/part/-1/download"])('запрещает посторонний путь "%s"', async address => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(metrikaTransferText(token, "GET", address, {}, undefined, fetcher)).rejects.toBeInstanceOf(MetrikaError);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([0, -1, 8388609, Infinity])("запрещает недопустимый предел %s", async limit => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(metrikaTransferText(token, "GET", path, {}, undefined, fetcher, limit)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("считает фактические байты, когда размер заголовка отсутствует", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("абв"));
    await expect(metrikaTransferText(token, "GET", path, {}, undefined, fetcher, 5)).rejects.toBeInstanceOf(MetrikaError);
  });
  it("отклоняет слишком большой размер из заголовка", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("x", { headers: { "Content-Length": "8388609" } }));
    await expect(metrikaTransferText(token, "GET", path, {}, undefined, fetcher, 8388608)).rejects.toThrow();
  });
  it("не заменяет неверный UTF-8 незаметно", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(new Uint8Array([0xc3, 0x28])));
    await expect(metrikaTransferText(token, "GET", path, {}, undefined, fetcher)).rejects.toBeInstanceOf(MetrikaError);
  });
  it("сохраняет точный номер JSON в общем клиенте", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"request_id":9007199254740993}'));
    await expect(metrikaTransferJson(token, "GET", "/management/v1/counter/123/logrequest/456", {}, undefined, fetcher)).resolves.toEqual({ request_id: "9007199254740993" });
  });
  it("не повторяет POST при повреждённом JSON", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("broken private body"));
    await expect(metrikaTransferJson(token, "POST", "/management/v1/counter/123/logrequests", {}, undefined, fetcher)).rejects.toBeInstanceOf(UnknownMetrikaMutationError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("отличает явный отказ POST от потери ответа", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("private refusal", { status: 403 }));
    await expect(metrikaTransferJson(token, "POST", "/management/v1/counter/123/logrequests", {}, undefined, fetcher)).rejects.toBeInstanceOf(MetrikaMutationRejected);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("не выдаёт токен и исходное тело ошибки", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("private body " + token, { status: 500 }));
    let message = "";
    try { await metrikaTransferText(token, "GET", path, {}, undefined, fetcher); } catch (error) { message = String(error); }
    expect(message).not.toBe("");
    expect(message).not.toContain(token);
    expect(message).not.toContain("private body");
  });
});
