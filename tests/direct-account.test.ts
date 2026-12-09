import { describe, expect, it, vi } from "vitest";
import { readDirectAccount } from "../src/server/integrations/direct-account";

const account = { ClientId: 123, Login: "fixture-salon", Currency: "RUB", Type: "CLIENT", Archived: "NO" };
describe("Чтение собственного кабинета Директа", () => {
  it("читает только собственный кабинет и не изменяет рекламу", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ result: { Clients: [account] } }));
    expect(await readDirectAccount("fixture-token", fetcher)).toEqual({ clientId: "123", login: "fixture-salon", currency: "RUB", type: "CLIENT" });
    const call = fetcher.mock.calls[0];
    if (!call) throw new Error("Запрос к Директу не выполнен");
    const [url, options] = call;
    expect(url).toBe("https://api.direct.yandex.com/json/v501/clients");
    expect(new Headers(options?.headers).get("Client-Login")).toBeNull();
    expect(JSON.parse(String(options?.body))).toEqual({ method: "get", params: { FieldNames: ["ClientId", "Login", "Currency", "Type", "Archived"] } });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([[], [account, account], [{ ...account, ClientId: "not-a-number" }], [{ ...account, Login: "bad\r\nlogin" }], [{ ...account, Currency: null }]].map(clients => ({ clients })))("не принимает неоднозначный или повреждённый кабинет", async ({ clients }) => {
    await expect(readDirectAccount("fixture-token", async () => Response.json({ result: { Clients: clients } }))).rejects.toMatchObject({ status: 502 });
  });
  it("не помечает архивный кабинет как готовое подключение", async () => {
    await expect(readDirectAccount("fixture-token", async () => Response.json({ result: { Clients: [{ ...account, Archived: "YES" }] } }))).rejects.toMatchObject({ status: 409 });
  });
  it("поясняет ограничение агентского кабинета", async () => {
    await expect(readDirectAccount("fixture-token", async () => Response.json({ result: { Clients: [{ ...account, Type: "AGENCY", Currency: undefined }] } }))).rejects.toMatchObject({ status: 409 });
  });
});
