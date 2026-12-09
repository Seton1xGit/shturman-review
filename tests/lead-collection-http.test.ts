import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectionSourceQuery, readCollectionBody } from "../src/server/analytics/lead-collection-http";

const request = (body: BodyInit, headers: HeadersInit = { "content-type": "application/json" }) => new Request("https://app.example.test/api/collect/leads", { method: "POST", body, headers, duplex: "half" } as RequestInit);
afterEach(() => vi.useRealTimers());
describe("Ограниченный публичный запрос", () => {
  it("читает JSON и отвергает иной тип, повреждённый JSON и неверный UTF-8", async () => {
    expect(await readCollectionBody(request('{"ok":true}'))).toEqual({ ok: true });
    await expect(readCollectionBody(request("{}", { "content-type": "application/json-bad" }))).rejects.toMatchObject({ status: 415 });
    await expect(readCollectionBody(request("{"))).rejects.toMatchObject({ status: 400 });
    await expect(readCollectionBody(request(new Uint8Array([0xff])))).rejects.toMatchObject({ status: 400 });
  });
  it("не верит маленькому Content-Length и считает фактические части", async () => {
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(3000)); controller.enqueue(new Uint8Array(1097)); controller.close(); } });
    await expect(readCollectionBody(request(stream, { "content-type": "application/json", "content-length": "1" }))).rejects.toMatchObject({ status: 413 });
    await expect(readCollectionBody(request("{}", { "content-type": "application/json", "content-length": "4097" }))).rejects.toMatchObject({ status: 413 });
  });
  it("медленное тело получает 408 через пять секунд, чтение отменено", async () => {
    vi.useFakeTimers(); const cancel = vi.fn();
    const operation = readCollectionBody(request(new ReadableStream<Uint8Array>({ cancel })));
    const expected = expect(operation).rejects.toMatchObject({ status: 408 });
    await vi.advanceTimersByTimeAsync(5000); await expected; expect(cancel).toHaveBeenCalledOnce();
  });
  it("таймер снят после успешного чтения", async () => {
    vi.useFakeTimers(); await readCollectionBody(request("{}")); expect(vi.getTimerCount()).toBe(0);
  });
  it("URL принимает ровно один UUID источника без дополнительных полей", () => {
    const id = randomUUID(); expect(collectionSourceQuery(new Request(`https://app.example.test/api/collect/leads?source=${id}`))).toBe(id);
    for (const query of ["", `source=${id}&source=${id}`, `source=${id}&owner=foreign`, "source=bad"]) expect(() => collectionSourceQuery(new Request(`https://app.example.test/api/collect/leads?${query}`))).toThrow();
  });
});
