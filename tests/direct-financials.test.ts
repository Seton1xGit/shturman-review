import { describe, it, expect, vi } from "vitest";
import { DirectClient, DirectError, UnknownMutationError } from "../src/server/integrations/yandex-direct";
import { DirectFinancials } from "../src/server/integrations/direct-financials";

const account = () => ({ ClientId: 123, CountryId: 225, Type: "CLIENT", Archived: "NO", Currency: "RUB", VatRate: 0.22, ForbiddenPlatform: "NONE", AvailableCampaignTypes: ["UNIFIED_CAMPAIGN", "TEXT_CAMPAIGN"], Grants: [{ Privilege: "EDIT_CAMPAIGNS", Value: "YES" }] });
const currencies = () => ({ Currencies: [{ Currency: "RUB", Properties: [{ Name: "FullName", Value: "российские рубли" }, { Name: "MinDailyBudgetForPeriod", Value: "50000000" }, { Name: "MaxDailyBudgetForPeriod", Value: "9007199254740993" }, { Name: "MinimumWeeklySpendLimit", Value: "300000000" }] }] });
function fixture(client: unknown = account(), dictionary: unknown = currencies()) {
  const fetcher = vi.fn<typeof fetch>(async (_url, options) => Response.json({ result: JSON.parse(String(options?.body)).method === "get" && String(_url).endsWith("/clients") ? { Clients: [client] } : dictionary }));
  return { fetcher, api: new DirectFinancials(new DirectClient({ token: "financial-fixture-only", fetcher })) };
}

describe("Параметры кабинета для финансовой подготовки", () => {
  it("читает только нужные поля и справочник валют, не создавая рекламу", async () => {
    const { api, fetcher } = fixture();
    expect(await api.read("123")).toEqual({ clientId: "123", countryId: 225, currency: "RUB", type: "CLIENT", vat: { raw: 0.22, unit: "unverified" }, channels: ["search", "network"], limits: { minDailyBudgetForPeriodMicros: 50000000n, maxDailyBudgetForPeriodMicros: 9007199254740993n, minimumWeeklySpendLimitMicros: 300000000n } });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(["https://api.direct.yandex.com/json/v501/clients", "https://api.direct.yandex.com/json/v501/dictionaries"]);
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body))).toEqual({ method: "get", params: { FieldNames: ["ClientId", "CountryId", "Currency", "Type", "Archived", "VatRate", "ForbiddenPlatform", "AvailableCampaignTypes", "Grants"] } });
    expect(JSON.parse(String(fetcher.mock.calls[1]![1]?.body))).toEqual({ method: "get", params: { DictionaryNames: ["Currencies"] } });
  });
  it.each(["SEARCH", "NETWORK", "NONE"])("учитывает запрет площадки %s", async blocked => {
    const result = await fixture({ ...account(), ForbiddenPlatform: blocked }).api.read("123");
    expect(result.channels).toEqual(blocked === "SEARCH" ? ["network"] : blocked === "NETWORK" ? ["search"] : ["search", "network"]);
  });
  it("читает доступность единой кампании в явно документированной строковой форме", async () => { expect((await fixture({ ...account(), AvailableCampaignTypes: "UNIFIED_CAMPAIGN" }).api.read("123")).currency).toBe("RUB"); });
  it("не превращает неизвестный НДС в нулевой налог", async () => { expect((await fixture({ ...account(), VatRate: null }).api.read("123")).vat).toEqual({ raw: null, unit: "unverified" }); });
  it("не переводит исходную ставку в сотые доли процента без подтверждения единицы", async () => { expect((await fixture({ ...account(), VatRate: 22 }).api.read("123")).vat).toEqual({ raw: 22, unit: "unverified" }); });
  it("читает прямого клиента без агентского разрешения, не выдавая допуск к расходу", async () => { const result = await fixture({ ...account(), Grants: [] }).api.read("123"); expect(result.clientId).toBe("123"); expect(result).not.toHaveProperty("canSpend"); expect(result).not.toHaveProperty("taxBasisPoints"); });
  it("сохраняет тип клиента агентства без обещания отсутствия комиссий", async () => { expect((await fixture({ ...account(), Type: "SUBCLIENT" }).api.read("123")).type).toBe("SUBCLIENT"); });
  it.each([
    { ClientId: 124 }, { Type: "AGENCY" }, { Archived: "YES" }, { Currency: "USD" }, { AvailableCampaignTypes: ["TEXT_CAMPAIGN"] }, { Type: "SUBCLIENT", Grants: [] }, { Type: "SUBCLIENT", Grants: [{ Privilege: "EDIT_CAMPAIGNS", Value: "NO" }] },
  ])("отклоняет недопустимый кабинет до чтения валют: %j", async change => { const { api, fetcher } = fixture({ ...account(), ...change }); await expect(api.read("123")).rejects.toMatchObject({ status: 409 }); expect(fetcher).toHaveBeenCalledTimes(1); });
  it.each([
    { ClientId: 0 }, { CountryId: 0 }, { VatRate: -1 }, { VatRate: "22" }, { VatRate: undefined }, { ForbiddenPlatform: "ALL" }, { AvailableCampaignTypes: [] }, { AvailableCampaignTypes: ["UNIFIED_CAMPAIGN", "UNIFIED_CAMPAIGN"] }, { AvailableCampaignTypes: { Items: ["UNIFIED_CAMPAIGN"] } }, { Grants: [{ Privilege: "EDIT_CAMPAIGNS", Value: "YES" }, { Privilege: "EDIT_CAMPAIGNS", Value: "NO" }] },
  ])("отвергает повреждённые сведения: %j", async change => { await expect(fixture({ ...account(), ...change }).api.read("123")).rejects.toBeInstanceOf(DirectError); });
  it.each(["", "0", "123.0", "00123", "9007199254740992", "123\n"])("проверяет сохранённый номер до сети: %j", async id => { const { api, fetcher } = fixture(); await expect(api.read(id)).rejects.toBeDefined(); expect(fetcher).not.toHaveBeenCalled(); });
  it.each(["0", "-1", "1.5", "1e6", " 50000000", "9223372036854775808", ""])("отвергает неверную денежную строку: %j", async value => { const data = currencies(); data.Currencies[0]!.Properties[1]!.Value = value; await expect(fixture(account(), data).api.read("123")).rejects.toBeInstanceOf(DirectError); });
  it("сохраняет целые суммы до границы 64-битного числа точно", async () => { const data = currencies(); data.Currencies[0]!.Properties[2]!.Value = "9223372036854775807"; expect((await fixture(account(), data).api.read("123")).limits.maxDailyBudgetForPeriodMicros).toBe(9223372036854775807n); });
  it.each(["нет валюты", "повтор валюты", "повтор свойства", "нет минимума", "переставленные пределы", "число вместо строки"])("отвергает неполный справочник: %s", async issue => {
    const data = currencies(); const properties = data.Currencies[0]!.Properties;
    if (issue === "нет валюты") data.Currencies = [];
    if (issue === "повтор валюты") data.Currencies.push(data.Currencies[0]!);
    if (issue === "повтор свойства") properties.push(properties[1]!);
    if (issue === "нет минимума") properties.splice(1, 1);
    if (issue === "переставленные пределы") properties[2]!.Value = "1";
    const raw: unknown = issue === "число вместо строки" ? { Currencies: [{ Currency: "RUB", Properties: [{ Name: "MinDailyBudgetForPeriod", Value: 50000000 }] }] } : data;
    await expect(fixture(account(), raw).api.read("123")).rejects.toBeInstanceOf(DirectError);
  });
  it.each(["clients", "dictionaries"])("не превращает сетевой сбой %s в успешный снимок или неизвестное изменение", async failed => {
    const valid = fixture(); const fetcher = vi.fn<typeof fetch>(async (url, options) => { if (String(url).endsWith(`/${failed}`)) throw Error("financial-fixture-only"); return valid.fetcher(url, options); });
    const error = await new DirectFinancials(new DirectClient({ token: "financial-fixture-only", fetcher })).read("123").catch(error => error);
    expect(error).toBeInstanceOf(DirectError); expect(error).not.toBeInstanceOf(UnknownMutationError); expect(error.message).not.toContain("financial-fixture-only"); expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith(`/${failed}`))).toHaveLength(1);
  });
});
