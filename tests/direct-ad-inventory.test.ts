import { describe, it, expect, vi } from "vitest";
import { DirectClient } from "../src/server/integrations/yandex-direct";
import { DirectAdInventory, type DraftAd } from "../src/server/integrations/direct-ad-inventory";

const expected: DraftAd = { Ads: [{ AdGroupId: 201, ResponsiveAd: { Titles: ["Техническая проверка", "Черновик объявления"], Texts: ["Показы не запускаются."], Href: "https://example.test" } }] };
function row() { return { Id: 401, CampaignId: 101, AdGroupId: 201, Type: "RESPONSIVE_AD", Status: "DRAFT", State: "OFF", ResponsiveAd: {
  Titles: expected.Ads[0].ResponsiveAd.Titles.map(Title => ({ Title, Status: "DRAFT" })), Texts: expected.Ads[0].ResponsiveAd.Texts.map(Text => ({ Text, Status: "DRAFT" })), Href: "https://example.test/",
  DisplayUrlPath: null, SitelinkSetId: null, AdImages: null, VideoExtensions: null, PriceExtension: null, BusinessId: null, AdExtensions: [],
} }; }
function fixture(replies: unknown[]) {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ result: replies.shift() }));
  return { reader: new DirectAdInventory(new DirectClient({ token: "fixture-token", fetcher })), fetcher };
}
describe("Точная сверка одного нового объявления", () => {
  it("сверяет все заголовки без зависимости от порядка и читает всю кампанию", async () => {
    const native = row(); native.ResponsiveAd.Titles.reverse(); const f = fixture([{ Ads: [native] }]);
    expect((await f.reader.find(101, expected, 401))?.Id).toBe(401);
    const request = JSON.parse(String(f.fetcher.mock.calls[0]![1]!.body));
    expect(request.method).toBe("get"); expect(request.params.SelectionCriteria).toEqual({ CampaignIds: [101] });
    expect(new URL(String(f.fetcher.mock.calls[0]![0])).pathname).toBe("/json/v501/ads");
    expect(request.params.ResponsiveAdFieldNames).toContain("Titles"); expect(request.params.ResponsiveAdFieldNames).toContain("Href");
  });
  it("сохраняет настоящий 64-битный номер объявления без округления", async () => {
    const exactId = "1927321241775545764";
    const body = JSON.stringify({ result: { Ads: [{ ...row(), Id: exactId }] } }).replace(`"Id":"${exactId}"`, `"Id":${exactId}`);
    const fetcher = vi.fn<typeof fetch>(async () => new Response(body, { headers: { "content-type": "application/json" } }));
    const reader = new DirectAdInventory(new DirectClient({ token: "fixture-token", fetcher }));
    expect((await reader.find(101, expected))?.Id).toBe(exactId);
  });
  it.each([{}, { Ads: [] }])("отсутствие объявления не считается подтверждённым add: %j", async raw => {
    expect(await fixture([raw]).reader.find(101, expected)).toBeNull();
  });
  it("прочитывает страницы с точного смещения", async () => {
    const f = fixture([{ Ads: [row()], LimitedBy: 1 }, { Ads: [{ ...row(), Id: 402 }] }]);
    expect(await f.reader.all(101)).toHaveLength(2); expect(JSON.parse(String(f.fetcher.mock.calls[1]![1]!.body)).params.Page.Offset).toBe(1);
  });
  it.each([{ Ads: [row()], LimitedBy: 2 }, { Ads: [], LimitedBy: 1 }, { unexpected: true }, [], { LimitedBy: 1 }, { Ads: [row(), row()] }])("отклоняет повреждённую последовательность: %j", async raw => {
    await expect(fixture([raw]).reader.all(101)).rejects.toThrow();
  });
  it("не отдаёт усечённый успешный список после предела обхода", async () => {
    const f = fixture(Array.from({ length: 100 }, (_, i) => ({ Ads: [{ ...row(), Id: 1000 + i }], LimitedBy: i + 1 })));
    await expect(f.reader.all(101)).rejects.toThrow(); expect(f.fetcher).toHaveBeenCalledTimes(100);
  });
  it("отклоняет дубли между страницами", async () => {
    await expect(fixture([{ Ads: [row()], LimitedBy: 1 }, { Ads: [row()] }]).reader.all(101)).rejects.toThrow();
  });
  it("несколько одинаковых объявлений требуют проверки", async () => {
    await expect(fixture([{ Ads: [row(), { ...row(), Id: 402 }] }]).reader.find(101, expected)).rejects.toThrow();
  });
  it.each([{ CampaignId: 102 }, { AdGroupId: 202 }, { Type: "TEXT_AD" }, { Status: "ACCEPTED" }, { Status: "PREACCEPTED" }, { Status: "MODERATION" }, { State: "ON" }, { State: "SUSPENDED" }, { Id: 402 }, { ResponsiveAd: undefined }])("не подтверждает другой объект или состояние: %j", async changed => {
    await expect(fixture([{ Ads: [{ ...row(), ...changed }] }]).reader.find(101, expected, 401)).rejects.toThrow();
  });
  it.each([
    { Titles: [{ Title: "Другой текст" }] }, { Titles: [{ Title: "Техническая проверка" }, { Title: "Техническая проверка" }] },
    { Texts: [{ Text: "Другое предложение" }] }, { Href: "https://example.test/another" }, { Href: "https://example.test/?campaign=other" },
    { Href: null }, { DisplayUrlPath: "other" }, { SitelinkSetId: 123 }, { AdImages: { Items: [{ AdImageHash: "other" }] } },
    { VideoExtensions: { Items: [{ Id: 123 }] } }, { PriceExtension: { Price: 999 } }, { BusinessId: 999 }, { AdExtensions: [{ AdExtensionId: 999 }] },
  ])("не подтверждает изменённое содержание или дополнительные материалы: %j", async changed => {
    const native = row(); await expect(fixture([{ Ads: [{ ...native, ResponsiveAd: { ...native.ResponsiveAd, ...changed } }] }]).reader.find(101, expected, 401)).rejects.toThrow();
  });
});
