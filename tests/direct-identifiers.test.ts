import { describe, it, expect, vi } from "vitest";
import { adIdSchema, parseDirectJson, stringifyDirectJson, publicAdId } from "../src/server/integrations/direct-identifiers";
import { DirectClient } from "../src/server/integrations/yandex-direct";
import { mutateDirect } from "../src/server/integrations/direct-mutation";

const exact = "1927321241775545764";
describe("Точные номера объявлений Директа", () => {
  it("читает исходный длинный целочисленный токен, а не округлённое число", () => {
    expect(parseDirectJson(`{"Id":${exact},"safe":123,"rate":22.5,"text":"${exact}"}`)).toEqual({ Id: exact, safe: 123, rate: 22.5, text: exact });
  });
  it("поддерживает верхнюю границу signed long без потери цифр", () => {
    expect(parseDirectJson('{"Id":9223372036854775807}')).toEqual({ Id: "9223372036854775807" });
    expect(adIdSchema.parse("9223372036854775807")).toBe("9223372036854775807");
  });
  it.each(["0", "-1", "01", "1e18", "1.5", "9223372036854775808", "123\"} ,\"Id\":1", 9007199254740992])("отклоняет неверный или уже неточный номер: %s", value => {
    expect(() => adIdSchema.parse(value)).toThrow();
  });
  it("safeParse возвращает отказ для дробной строки без внутреннего исключения BigInt", () => {
    expect(() => adIdSchema.safeParse("1.5")).not.toThrow();
    expect(adIdSchema.safeParse("1.5").success).toBe(false);
  });
  it("малые номера остаются совместимыми числами, длинные — точными строками", () => {
    expect(publicAdId("401")).toBe(401); expect(publicAdId(exact)).toBe(exact);
    expect(publicAdId("9007199254740991")).toBe(Number.MAX_SAFE_INTEGER);
  });
  it("не отправляет длинный номер как строку или округлённое число", () => {
    const encoded = stringifyDirectJson({ SelectionCriteria: { Ids: [exact, 401] } });
    expect(encoded).toBe(`{"SelectionCriteria":{"Ids":[${exact},401]}}`);
    expect(parseDirectJson(encoded)).toEqual({ SelectionCriteria: { Ids: [exact, 401] } });
  });
  it("не меняет цифровой заголовок или адрес", () => {
    expect(stringifyDirectJson({ Id: exact, Titles: [exact], Href: `https://example.test/${exact}` })).toBe(`{"Id":${exact},"Titles":["${exact}"],"Href":"https://example.test/${exact}"}`);
  });
  it("не сериализует уже округлённый номер", () => {
    expect(() => stringifyDirectJson({ SelectionCriteria: { Ids: [9007199254740992] } })).toThrow();
  });
  it("не восстанавливает длинный номер из научной записи догадкой", () => {
    const parsed = parseDirectJson('{"Id":1.927321241775545764e18}') as { Id: unknown };
    expect(() => adIdSchema.parse(parsed.Id)).toThrow();
  });
  it.each(["9007199254740990.5", "401.0", "4.01e2"])("не округляет неверный целочисленный токен Id: %s", token => {
    const parsed = parseDirectJson(`{"Id":${token}}`) as { Id: unknown };
    expect(() => adIdSchema.parse(parsed.Id)).toThrow();
  });
  it("ответ add сохраняет точный номер и следующий запрос использует те же цифры", async () => {
    const fetcher = vi.fn<typeof fetch>(async (_url, options) => {
      const body = String(options?.body);
      if (body.includes('"method":"add"')) return new Response(`{"result":{"AddResults":[{"Id":${exact}}]}}`);
      expect(body).toContain(`"Ids":[${exact}]`);
      return new Response(`{"result":{"SuspendResults":[{"Id":${exact}}]}}`);
    });
    const client = new DirectClient({ token: "fixture-token", fetcher });
    expect(await mutateDirect(client, "ads", "add", { Ads: [{ AdGroupId: 201, ResponsiveAd: {} }] }, 1)).toMatchObject([{ status: "applied", id: exact }]);
    expect(await mutateDirect(client, "ads", "suspend", { SelectionCriteria: { Ids: [exact] } }, 1)).toMatchObject([{ status: "applied", id: exact }]);
  });
  it("остальные виды объектов не получают молча неточный номер", async () => {
    const client = new DirectClient({ token: "fixture-token", fetcher: async () => new Response(`{"result":{"AddResults":[{"Id":${exact}}]}}`) });
    expect(await mutateDirect(client, "campaigns", "add", { Campaigns: [{}] }, 1)).toEqual([{ index: 0, status: "unknown" }]);
  });
});
