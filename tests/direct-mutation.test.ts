import { describe, expect, it, vi } from "vitest";
import { DirectClient, UnknownMutationError } from "../src/server/integrations/yandex-direct";
import { mutateDirect } from "../src/server/integrations/direct-mutation";

function client(result: unknown) {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ result }));
  return { api: new DirectClient({ token: "fixture-token", fetcher }), fetcher };
}
describe("Результат каждого изменяемого объекта Директа", () => {
  it("сохраняет частичный успех и отказ по соответствующим объектам", async () => {
    const { api } = client({ AddResults: [{ Id: 123 }, { Errors: [{ Code: 6000, Message: "Отказ для второго объекта" }] }] });
    expect(await mutateDirect(api, "ads", "add", { Ads: [{}, {}] }, 2)).toEqual([
      { index: 0, status: "applied", id: 123, warnings: [] },
      { index: 1, status: "rejected", errors: [{ code: 6000, message: "Отказ для второго объекта" }], warnings: [] },
    ]);
  });
  it("предупреждение с идентификатором означает выполненную операцию", async () => {
    const { api } = client({ SuspendResults: [{ Id: 456, Warnings: [{ Code: 10200, Message: "Уже остановлено" }] }] });
    expect(await mutateDirect(api, "ads", "suspend", { SelectionCriteria: { Ids: [456] } }, 1)).toEqual([{ index: 0, status: "applied", id: 456, warnings: [{ code: 10200, message: "Уже остановлено" }] }]);
  });
  it("сохраняет неопределённость отдельного объекта без потери известного успеха", async () => {
    const { api } = client({ AddResults: [{ Id: 123 }, {}] });
    expect(await mutateDirect(api, "ads", "add", { Ads: [{}, {}] }, 2)).toEqual([{ index: 0, status: "applied", id: 123, warnings: [] }, { index: 1, status: "unknown" }]);
  });
  it.each([{ Id: 0 }, { Id: 1.5 }, { Id: "9223372036854775808" }, { Id: 123, Errors: [{ Code: 1 }] }, { Id: 123, Warnings: [{ Message: "Нет кода" }] }])("не считает противоречивую запись достоверным успехом", async entry => {
    const { api } = client({ AddResults: [entry] });
    expect(await mutateDirect(api, "ads", "add", { Ads: [{}] }, 1)).toEqual([{ index: 0, status: "unknown" }]);
  });
  it.each([{}, { AddResults: [] }, { AddResults: [{ Id: 123 }, { Id: 456 }] }])("требует сверки при отсутствии или неверном числе результатов", async result => {
    const { api, fetcher } = client(result);
    await expect(mutateDirect(api, "ads", "add", { Ads: [{}] }, 1)).rejects.toBeInstanceOf(UnknownMutationError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("не повторяет изменяющий запрос после потери ответа", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => { throw new Error("Lost response"); });
    await expect(mutateDirect(new DirectClient({ token: "fixture-token", fetcher }), "ads", "add", { Ads: [{}] }, 1)).rejects.toBeInstanceOf(UnknownMutationError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("проверяет число ожидаемых объектов до обращения к площадке", async () => {
    const { api, fetcher } = client({ AddResults: [] });
    await expect(mutateDirect(api, "ads", "add", { Ads: [{}] }, 0)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
