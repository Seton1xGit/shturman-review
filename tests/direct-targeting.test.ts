import { describe, expect, it, vi } from "vitest";
import { DirectClient, DirectError } from "../src/server/integrations/yandex-direct";
import { DirectTargeting } from "../src/server/integrations/direct-targeting";

const keyword = (id = 30, phrase = "---autotargeting") => ({ Id: id, Keyword: phrase, CampaignId: 10, AdGroupId: 20, State: "OFF" });
const region = (id = 54) => ({ GeoRegionId: id, GeoRegionName: "Екатеринбург", ParentGeoRegionNames: { Items: ["Россия"] } });
const group = () => ({ campaignId: 10, name: "Маникюр", regionIds: [54] });
function fixture(pages: unknown[] = [{ Keywords: [keyword()] }]) {
  let index = 0;
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ result: pages[index++] }));
  return { api: new DirectTargeting(new DirectClient({ token: "targeting-fixture", fetcher })), fetcher };
}
function requests(fetcher: ReturnType<typeof fixture>["fetcher"]) {
  return fetcher.mock.calls.map(([url, options]) => ({ url: String(url), ...JSON.parse(String(options?.body)) }));
}
describe("Подготовка группы и автоматического подбора", () => {
  it("проверяет регионы существующим справочником и готовит единую группу", async () => {
    const { api, fetcher } = fixture([{ GeoRegions: [region()] }]);
    expect(await api.prepareGroup({ ...group(), name: " Маникюр " })).toEqual({ AdGroups: [{ Name: "Маникюр", CampaignId: 10, RegionIds: [54], UnifiedAdGroup: { OfferRetargeting: "NO" } }] });
    expect(requests(fetcher)).toEqual([{ url: "https://api.direct.yandex.com/json/v501/dictionaries", method: "getGeoRegions", params: { SelectionCriteria: { RegionIds: [54] }, FieldNames: ["GeoRegionId", "GeoRegionName", "ParentGeoRegionNames"], Page: { Limit: 100, Offset: 0 } } }]);
  });
  it("сохраняет выбранный порядок регионов и не держит ссылку на входной массив", async () => {
    const { api } = fixture([{ GeoRegions: [region(54), region(55)] }]);
    const input = { ...group(), regionIds: [55, 54] }; const result = await api.prepareGroup(input);
    input.regionIds.push(99);
    expect(result.AdGroups[0]?.RegionIds).toEqual([55, 54]);
  });
  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "10", null])("отклоняет неверную кампанию %s до чтения", async campaignId => {
    const { api, fetcher } = fixture();
    await expect(api.prepareGroup({ ...group(), campaignId } as never)).rejects.toThrow(); expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(["", "   ", "a".repeat(256), "Тест\nГруппа", "Тест\0", null])("отклоняет неверное имя %s до чтения", async name => {
    const { api, fetcher } = fixture();
    await expect(api.prepareGroup({ ...group(), name } as never)).rejects.toThrow(); expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([[], [0], [-54], [54, 54], [1.5], ["54"], Array.from({ length: 51 }, (_, i) => i + 1)].map(regionIds => ({ regionIds })))("отклоняет неверную географию $regionIds", async ({ regionIds }) => {
    const { api, fetcher } = fixture();
    await expect(api.prepareGroup({ ...group(), regionIds } as never)).rejects.toThrow(); expect(fetcher).not.toHaveBeenCalled();
  });
  it("не подставляет весь мир вместо отсутствующего региона", async () => {
    const { api, fetcher } = fixture([{ GeoRegions: [] }]); await expect(api.prepareGroup(group())).rejects.toThrow("регион"); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("читает существующее условие и готовит все категории без отправки изменения", async () => {
    const { api, fetcher } = fixture();
    expect(await api.prepareAutotargeting({ campaignId: 10, groupId: 20 })).toEqual({ keywordId: 30, observedState: "OFF", update: { Keywords: [{ Id: 30, AutotargetingSettings: { Categories: { Exact: "YES", Narrow: "YES", Alternative: "YES", Accessory: "YES", Broader: "YES" }, BrandOptions: { WithoutBrands: "YES", WithAdvertiserBrand: "YES", WithCompetitorsBrand: "YES" } } }] } });
    expect(requests(fetcher)).toEqual([{ url: "https://api.direct.yandex.com/json/v501/keywords", method: "get", params: { SelectionCriteria: { AdGroupIds: [20] }, FieldNames: ["Id", "Keyword", "AdGroupId", "CampaignId", "State"], Page: { Limit: 100, Offset: 0 } } }]);
  });
  it.each(["ON", "OFF", "SUSPENDED"])("возвращает наблюдавшееся состояние %s без возобновления", async State => {
    const { api, fetcher } = fixture([{ Keywords: [{ ...keyword(), State }] }]); expect((await api.prepareAutotargeting({ campaignId: 10, groupId: 20 })).observedState).toBe(State); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("читает все страницы, включая обычные фразы", async () => {
    const { api, fetcher } = fixture([{ Keywords: [keyword(31, "маникюр")], LimitedBy: 1 }, { Keywords: [keyword()] }]);
    expect((await api.prepareAutotargeting({ campaignId: 10, groupId: 20 })).keywordId).toBe(30);
    expect(requests(fetcher).map(x => x.params.Page.Offset)).toEqual([0, 1]);
  });
  it("не останавливается на первом совпадении и замечает второе", async () => {
    const { api, fetcher } = fixture([{ Keywords: [keyword()], LimitedBy: 1 }, { Keywords: [keyword(32)] }]);
    await expect(api.prepareAutotargeting({ campaignId: 10, groupId: 20 })).rejects.toThrow("один"); expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([{ Keywords: [] }, { Keywords: [keyword(31, "маникюр")] }])("не создаёт условие вслепую при отсутствии совпадения", async page => {
    const { api, fetcher } = fixture([page]); await expect(api.prepareAutotargeting({ campaignId: 10, groupId: 20 })).rejects.toThrow("один"); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([{ CampaignId: 11 }, { AdGroupId: 21 }, { Id: 0 }, { Id: 1.5 }, { Id: "30" }, { State: "UNKNOWN" }, { Keyword: null }, { CampaignId: undefined }, { State: undefined }])("отклоняет чужую или неполную строку %j", async patch => {
    const { api } = fixture([{ Keywords: [{ ...keyword(), ...patch }] }]); await expect(api.prepareAutotargeting({ campaignId: 10, groupId: 20 })).rejects.toBeInstanceOf(DirectError);
  });
  it("проверяет принадлежность также у обычной фразы", async () => {
    const { api } = fixture([{ Keywords: [keyword(), { ...keyword(31, "маникюр"), AdGroupId: 999 }] }]); await expect(api.prepareAutotargeting({ campaignId: 10, groupId: 20 })).rejects.toThrow();
  });
  it("отклоняет повтор номера на следующей странице", async () => {
    const { api } = fixture([{ Keywords: [keyword()], LimitedBy: 1 }, { Keywords: [keyword(30, "обычная фраза")] }]); await expect(api.prepareAutotargeting({ campaignId: 10, groupId: 20 })).rejects.toThrow("повтор");
  });
  it.each([{ Keywords: [], LimitedBy: 1 }, { Keywords: [keyword()], LimitedBy: 2 }, { Keywords: [keyword()], LimitedBy: 0 }, { Keywords: [keyword()], LimitedBy: null }, {}])("отклоняет неполную страницу %j", async page => {
    const { api } = fixture([page]); await expect(api.prepareAutotargeting({ campaignId: 10, groupId: 20 })).rejects.toBeInstanceOf(DirectError);
  });
  it("не возвращает непроверенный остаток после 20 страниц", async () => {
    const { api, fetcher } = fixture(Array.from({ length: 20 }, (_, i) => ({ Keywords: [keyword(i + 100, "обычная фраза")], LimitedBy: i + 1 })));
    await expect(api.prepareAutotargeting({ campaignId: 10, groupId: 20 })).rejects.toThrow("полный"); expect(fetcher).toHaveBeenCalledTimes(20);
  });
  it.each(["campaignId", "groupId"] as const)("проверяет %s до сети", async key => {
    const { api, fetcher } = fixture(); await expect(api.prepareAutotargeting({ campaignId: 10, groupId: 20, [key]: 0 })).rejects.toThrow(); expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([401, 403, 429, 500])("не скрывает HTTP %d и не повторяет чтение", async status => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status })); const api = new DirectTargeting(new DirectClient({ token: "fixture", fetcher }));
    await expect(api.prepareAutotargeting({ campaignId: 10, groupId: 20 })).rejects.toBeInstanceOf(DirectError); expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
