import { describe, expect, it } from "vitest";
import { DirectClient, DirectError, UnknownMutationError } from "../src/server/integrations/yandex-direct";

function client(response: Response) {
  return new DirectClient({ token: "test-token", fetcher: async () => response });
}

describe("Прямое подключение к Директу", () => {
  it("передаёт разрешение в заголовке и запрашивает актуальную версию", async () => {
    let captured: { url: string; init?: RequestInit } | undefined;
    const api = new DirectClient({ token: "test-token", login: "salon", fetcher: async (url, init) => {
      captured = { url: String(url), init };
      return Response.json({ result: { Campaigns: [] } });
    } });
    await api.call("campaigns", "get", { FieldNames: ["Id"] });
    expect(captured?.url).toBe("https://api.direct.yandex.com/json/v501/campaigns");
    const headers = new Headers(captured?.init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer test-token");
    expect(headers.get("Client-Login")).toBe("salon");
    expect(captured?.init?.body).toContain('"method":"get"');
  });
  it("не выдаёт частичный успех за полностью выполненную операцию", async () => {
    const api = client(Response.json({ result: { AddResults: [{ Id: 1 }, { Errors: [{ Code: 1000, Message: "invalid" }] }] } }));
    const result = await api.call<{ AddResults: unknown[] }>("campaigns", "add", { Campaigns: [] });
    expect(result.AddResults).toHaveLength(2);
    // The caller must persist and reconcile each item, not assume all succeeded.
  });
  it("распознаёт ошибку площадки даже при успешном сетевом ответе", async () => {
    const api = client(Response.json({ error: { error_code: 53, error_string: "Invalid token", request_id: "req-1" } }));
    await expect(api.call("campaigns", "get", {})).rejects.toMatchObject({ code: 53, requestId: "req-1" });
  });
  it("принимает очередь отчёта за ожидание, а не готовые данные", async () => {
    const result = await client(new Response(null, { status: 201, headers: { retryIn: "7" } })).report({});
    expect(result).toEqual({ status: "pending", retryAfterSeconds: 7 });
  });
  it("понимает ответ о продолжающейся подготовке отчёта", async () => {
    expect(await client(new Response(null, { status: 202 })).report({})).toEqual({ status: "pending", retryAfterSeconds: 10 });
  });
  it("отдаёт готовый отчёт без подмены строк данными", async () => {
    expect(await client(new Response("Date\tCost\n2026-11-17\t100", { status: 200 })).report({})).toEqual({ status: "ready", tsv: "Date\tCost\n2026-11-17\t100" });
  });
  it("потерю ответа на изменение обозначает как неизвестный исход", async () => {
    let calls = 0;
    const api = new DirectClient({ token: "test-token", fetcher: async () => { calls++; throw new Error("lost response"); } });
    await expect(api.call("campaigns", "add", {})).rejects.toBeInstanceOf(UnknownMutationError);
    expect(calls).toBe(1);
  });
  it("не разрешает случайный метод или адрес из пользовательских данных", async () => {
    await expect(client(Response.json({})).call("https://internal", "get", {})).rejects.toThrow();
    await expect(client(Response.json({})).call("campaigns", "unknown", {})).rejects.toThrow();
  });
  it("отвергает отсутствующий результат и сетевую ошибку чтения", async () => {
    await expect(client(Response.json({})).call("campaigns", "get", {})).rejects.toBeInstanceOf(DirectError);
    await expect(client(new Response("bad gateway", { status: 502 })).call("campaigns", "get", {})).rejects.toBeInstanceOf(DirectError);
  });
});
