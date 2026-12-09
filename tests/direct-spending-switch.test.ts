import { afterEach, expect, it, vi } from "vitest";
import { DirectClient, DirectError, UnknownMutationError } from "../src/server/integrations/yandex-direct";

afterEach(() => { vi.unstubAllEnvs(); });

function fixture() {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ result: {} }));
  return { fetcher, client: new DirectClient({ token: "fixture-no-live-token", fetcher }) };
}

it.each([undefined, "", "false", "0", "TRUE", " true ", "true\n"].map(flag => ({ flag })))
  ("при выключенном или неверном флаге $flag запуск и модерация не доходят до сети", async ({ flag }) => {
    vi.stubEnv("AD_SPENDING_ENABLED", flag);
    const f = fixture();
    for (const [service, method] of [["campaigns", "resume"], ["ads", "moderate"]]) {
      const error = await f.client.call(service!, method!, { SelectionCriteria: { Ids: [1] } }).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(DirectError);
      expect(error).not.toBeInstanceOf(UnknownMutationError);
      expect((error as Error).message).toContain("выключен");
    }
    expect(f.fetcher).not.toHaveBeenCalled();
  });

it("явное true сохраняет транспорт запуска и модерации для будущего денежного допуска", async () => {
  vi.stubEnv("AD_SPENDING_ENABLED", "true"); const f = fixture();
  await f.client.call("campaigns", "resume", { SelectionCriteria: { Ids: [1] } });
  await f.client.call("ads", "moderate", { SelectionCriteria: { Ids: [1] } });
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(f.fetcher.mock.calls[0]![1]?.body)).method).toBe("resume");
  expect(JSON.parse(String(f.fetcher.mock.calls[1]![1]?.body)).method).toBe("moderate");
});

it("проверяет флаг перед каждым вызовом уже созданного клиента", async () => {
  vi.stubEnv("AD_SPENDING_ENABLED", "true"); const f = fixture();
  await f.client.call("campaigns", "resume", { SelectionCriteria: { Ids: [1] } });
  vi.stubEnv("AD_SPENDING_ENABLED", "false");
  await expect(f.client.call("campaigns", "resume", { SelectionCriteria: { Ids: [1] } })).rejects.toBeInstanceOf(DirectError);
  expect(f.fetcher).toHaveBeenCalledTimes(1);
});

it("выключенный запуск сохраняет чтение, остановку и подготовку черновиков", async () => {
  vi.stubEnv("AD_SPENDING_ENABLED", "false"); const f = fixture();
  for (const method of ["get", "suspend", "add", "update"]) await f.client.call("campaigns", method, {});
  expect(f.fetcher).toHaveBeenCalledTimes(4);
});
