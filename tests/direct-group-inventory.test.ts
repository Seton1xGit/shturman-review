import { describe, it, expect, vi } from "vitest";
import { DirectClient } from "../src/server/integrations/yandex-direct";
import { DirectGroupInventory, type DraftGroup } from "../src/server/integrations/direct-group-inventory";

const expected: DraftGroup = { Name: "Группа · sht:unique:search", CampaignId: 101, RegionIds: [54, 55], UnifiedAdGroup: { OfferRetargeting: "NO" } };
function row() { return { ...structuredClone(expected), Id: 201, Type: "UNIFIED_AD_GROUP", Status: "DRAFT", RestrictedRegionIds: null, NegativeKeywords: null, NegativeKeywordSharedSetIds: null, TrackingParams: null }; }
function fixture(replies: unknown[]) {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ result: replies.shift() }));
  return { reader: new DirectGroupInventory(new DirectClient({ token: "fixture-token", fetcher })), fetcher };
}
describe("Точная сверка пустой группы", () => {
  it("читает только группы известного родителя и сравнивает полный набор регионов", async () => {
    const native = row(); native.RegionIds.reverse();
    const f = fixture([{ AdGroups: [native] }]);
    expect((await f.reader.find(expected, 201))?.Id).toBe(201);
    const request = JSON.parse(String(f.fetcher.mock.calls[0]![1]!.body));
    expect(request.method).toBe("get"); expect(request.params.SelectionCriteria).toEqual({ CampaignIds: [101] });
    expect(new URL(String(f.fetcher.mock.calls[0]![0])).pathname).toBe("/json/v501/adgroups");
    expect(request.params.UnifiedAdGroupFieldNames).toEqual(["OfferRetargeting"]);
  });
  it.each([{ AdGroups: [] }, {}])("пустой ответ означает отсутствие группы: %j", async result => {
    const f = fixture([result]); expect(await f.reader.find(expected)).toBeNull();
  });
  it("продолжает страницы с точного смещения", async () => {
    const a = row(), b = { ...row(), Id: 202, Name: "Другая группа" };
    const f = fixture([{ AdGroups: [a], LimitedBy: 1 }, { AdGroups: [b] }]);
    expect(await f.reader.all(101)).toHaveLength(2);
    expect(JSON.parse(String(f.fetcher.mock.calls[1]![1]!.body)).params.Page).toEqual({ Limit: 100, Offset: 1 });
  });
  it.each([
    { AdGroups: [row()], LimitedBy: 2 }, { AdGroups: [], LimitedBy: 1 },
    { AdGroups: [row(), row()] }, { unexpected: true }, [], { LimitedBy: 1 },
  ])("отклоняет неполную или повреждённую последовательность: %j", async result => {
    await expect(fixture([result]).reader.all(101)).rejects.toThrow();
  });
  it("не возвращает неполный список после предела обхода", async () => {
    const results = Array.from({ length: 100 }, (_, i) => ({ AdGroups: [{ ...row(), Id: 1000 + i }], LimitedBy: i + 1 }));
    const f = fixture(results); await expect(f.reader.all(101)).rejects.toThrow(); expect(f.fetcher).toHaveBeenCalledTimes(100);
  });
  it("отклоняет повтор между страницами", async () => {
    await expect(fixture([{ AdGroups: [row()], LimitedBy: 1 }, { AdGroups: [row()] }]).reader.all(101)).rejects.toThrow();
  });
  it("не принимает одноимённые группы за однозначный результат", async () => {
    await expect(fixture([{ AdGroups: [row(), { ...row(), Id: 202 }] }]).reader.find(expected)).rejects.toThrow();
  });
  it.each([
    { CampaignId: 102 }, { Type: "TEXT_AD_GROUP" }, { Status: "ACCEPTED" },
    { Status: "PREACCEPTED" }, { RegionIds: [54] }, { RegionIds: [54, 54] }, { RegionIds: [54, 56] },
    { UnifiedAdGroup: { OfferRetargeting: "YES" } }, { UnifiedAdGroup: undefined },
    { RestrictedRegionIds: { Items: [55] } }, { NegativeKeywords: { Items: ["бесплатно"] } },
    { NegativeKeywordSharedSetIds: { Items: [10] } }, { TrackingParams: "utm_source=other" },
  ])("не подтверждает изменённые настройки: %j", async changed => {
    await expect(fixture([{ AdGroups: [{ ...row(), ...changed }] }]).reader.find(expected, 201)).rejects.toThrow();
  });
  it("не подтверждает другой номер с тем же именем", async () => {
    await expect(fixture([{ AdGroups: [{ ...row(), Id: 202 }] }]).reader.find(expected, 201)).rejects.toThrow();
  });
  it("не подтверждает переименованный известный объект", async () => {
    await expect(fixture([{ AdGroups: [{ ...row(), Name: "Изменено владельцем" }] }]).reader.find(expected, 201)).rejects.toThrow();
  });
});
