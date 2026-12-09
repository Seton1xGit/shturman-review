import { describe, it, expect, vi } from "vitest";
import { DirectClient } from "../src/server/integrations/yandex-direct";
import { DirectTargeting, targetingUpdateSchema } from "../src/server/integrations/direct-targeting";

const settings = { Categories: { Exact: "YES", Narrow: "YES", Alternative: "YES", Accessory: "YES", Broader: "YES" }, BrandOptions: { WithoutBrands: "YES", WithAdvertiserBrand: "YES", WithCompetitorsBrand: "YES" } };
const update = targetingUpdateSchema.parse({ Keywords: [{ Id: 301, AutotargetingSettings: settings }] });
function row() { return { Id: 301, Keyword: "---autotargeting", CampaignId: 101, AdGroupId: 201, State: "ON", Status: "ACCEPTED", AutotargetingSettings: structuredClone(settings) }; }
function fixture(raw: unknown) {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ result: raw }));
  return { targeting: new DirectTargeting(new DirectClient({ token: "fixture-token", fetcher })), fetcher };
}
const input = { campaignId: 101, groupId: 201, update };
describe("Подтверждение настроек известного автотаргетинга", () => {
  it("использует отдельные массивы полей категорий и брендов", async () => {
    const f = fixture({ Keywords: [row()] }); expect((await f.targeting.verifyAutotargeting(input)).Id).toBe(301);
    const request = JSON.parse(String(f.fetcher.mock.calls[0]![1]!.body));
    expect(request.params.SelectionCriteria).toEqual({ Ids: [301], AdGroupIds: [201] });
    expect(request.params.FieldNames).not.toContain("AutotargetingSettings");
    expect(request.params.AutotargetingSettingsCategoriesFieldNames).toEqual(["Exact", "Narrow", "Alternative", "Accessory", "Broader"]);
    expect(request.params.AutotargetingSettingsBrandOptionsFieldNames).toEqual(["WithoutBrands", "WithAdvertiserBrand", "WithCompetitorsBrand"]);
    expect(request.method).toBe("get");
  });
  it("не запрашивает страницу ровно на один объект при чтении одного известного номера", async () => {
    const fetcher = vi.fn<typeof fetch>(async (_url, options) => {
      const request = JSON.parse(String(options?.body));
      return Response.json({ result: { Keywords: [row()], ...(request.params.Page.Limit === 1 ? { LimitedBy: 1 } : {}) } });
    });
    const targeting = new DirectTargeting(new DirectClient({ token: "fixture-token", fetcher }));
    expect((await targeting.verifyAutotargeting(input)).Id).toBe(301);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(["OFF", "ON", "SUSPENDED"])("чтение не возобновляет остановленное условие: %s", async State => {
    const f = fixture({ Keywords: [{ ...row(), State }] }); expect((await f.targeting.verifyAutotargeting(input)).State).toBe(State); expect(f.fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([{ Keywords: [] }, {}, { Keywords: [row(), row()] }, { Keywords: [row()], LimitedBy: 1 }])("не подтверждает неполный результат: %j", async raw => {
    await expect(fixture(raw).targeting.verifyAutotargeting(input)).rejects.toThrow();
  });
  it.each([{ Id: 302 }, { CampaignId: 102 }, { AdGroupId: 202 }, { Keyword: "другая фраза" }, { Status: "UNKNOWN" }, { Status: "REJECTED" }, { AutotargetingSettings: null }])("отклоняет подмену объекта: %j", async changed => {
    await expect(fixture({ Keywords: [{ ...row(), ...changed }] }).targeting.verifyAutotargeting(input)).rejects.toThrow();
  });
  it.each(["Exact", "Narrow", "Alternative", "Accessory", "Broader"])("проверяет категорию %s", async key => {
    const native = row(); Object.assign(native.AutotargetingSettings.Categories, { [key]: "NO" });
    await expect(fixture({ Keywords: [native] }).targeting.verifyAutotargeting(input)).rejects.toThrow();
  });
  it.each(["WithoutBrands", "WithAdvertiserBrand", "WithCompetitorsBrand"])("проверяет настройку бренда %s", async key => {
    const native = row(); Object.assign(native.AutotargetingSettings.BrandOptions, { [key]: "NO" });
    await expect(fixture({ Keywords: [native] }).targeting.verifyAutotargeting(input)).rejects.toThrow();
  });
});
