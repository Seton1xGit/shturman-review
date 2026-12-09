import { z } from "zod";
import { DomainError } from "../errors";
import { DirectPrerequisites } from "./direct-prerequisites";
import { DirectClient, DirectError } from "./yandex-direct";

const id = z.number().int().positive().safe();
const groupInput = z.strictObject({
  campaignId: id,
  name: z.string().refine(value => !/[\x00-\x1f\x7f]/.test(value)).trim().min(1).max(255),
  regionIds: z.array(id).min(1).max(50).refine(values => new Set(values).size === values.length),
});
const targetingInput = z.strictObject({ campaignId: id, groupId: id });
const desiredSettingsSchema = z.object({
  Categories: z.object({ Exact: z.literal("YES"), Narrow: z.literal("YES"), Alternative: z.literal("YES"), Accessory: z.literal("YES"), Broader: z.literal("YES") }).strict(),
  BrandOptions: z.object({ WithoutBrands: z.literal("YES"), WithAdvertiserBrand: z.literal("YES"), WithCompetitorsBrand: z.literal("YES") }).strict(),
}).strict();
export const targetingUpdateSchema = z.object({ Keywords: z.tuple([z.object({ Id: id, AutotargetingSettings: desiredSettingsSchema }).strict()]) }).strict();
const keywordSchema = z.object({
  Id: id, Keyword: z.string().min(1).max(4096), AdGroupId: id, CampaignId: id,
  State: z.enum(["ON", "OFF", "SUSPENDED"]),
});
const pageSchema = z.object({ Keywords: z.array(keywordSchema).max(100), LimitedBy: id.optional() });

/** Prepares payloads only. Publication ownership, durable steps and spending gates remain the caller's responsibility. */
export class DirectTargeting {
  constructor(private readonly client: DirectClient) {}

  async prepareGroup(input: { campaignId: number; name: string; regionIds: number[] }) {
    const parsed = groupInput.safeParse(input);
    if (!parsed.success) throw new DomainError("Нужны номер кампании, название группы и от 1 до 50 разных регионов.");
    const { campaignId, name, regionIds } = parsed.data;
    const regions = await new DirectPrerequisites(this.client).verifyRegions(regionIds);
    return { AdGroups: [{ Name: name, CampaignId: campaignId, RegionIds: regions.map(region => region.id), UnifiedAdGroup: { OfferRetargeting: "NO" as const } }] };
  }

  async verifyAutotargeting(input: { campaignId: number; groupId: number; update: z.infer<typeof targetingUpdateSchema> }) {
    const parent = targetingInput.parse({ campaignId: input.campaignId, groupId: input.groupId }), expected = targetingUpdateSchema.parse(input.update).Keywords[0];
    const raw = await this.client.call("keywords", "get", {
      SelectionCriteria: { Ids: [expected.Id], AdGroupIds: [parent.groupId] },
      FieldNames: ["Id", "Keyword", "AdGroupId", "CampaignId", "State", "Status"],
      AutotargetingSettingsCategoriesFieldNames: ["Exact", "Narrow", "Alternative", "Accessory", "Broader"],
      AutotargetingSettingsBrandOptionsFieldNames: ["WithoutBrands", "WithAdvertiserBrand", "WithCompetitorsBrand"],
      // One exact ID can return at most one row; asking for two avoids a boundary cursor.
      Page: { Limit: 2, Offset: 0 },
    });
    const parsed = z.object({ Keywords: z.array(keywordSchema.extend({
      Status: z.enum(["DRAFT", "ACCEPTED"]), AutotargetingSettings: desiredSettingsSchema,
    })).length(1), LimitedBy: id.optional() }).safeParse(raw);
    if (!parsed.success || parsed.data.LimitedBy !== undefined) throw new DirectError("Директ не подтвердил точные настройки автоматического подбора аудитории.");
    const found = parsed.data.Keywords[0]!;
    if (found.Id !== expected.Id || found.CampaignId !== parent.campaignId || found.AdGroupId !== parent.groupId || found.Keyword !== "---autotargeting") throw new DirectError("Ответ относится к другому условию показа.");
    return found;
  }

  async prepareAutotargeting(input: { campaignId: number; groupId: number }) {
    const parsed = targetingInput.safeParse(input);
    if (!parsed.success) throw new DomainError("Нужны номера кампании и группы объявлений.");
    const { campaignId, groupId } = parsed.data;
    const seen = new Set<number>();
    const matches: z.infer<typeof keywordSchema>[] = [];
    let offset = 0;
    for (let page = 0; page < 20; page++) {
      const raw = await this.client.call("keywords", "get", {
        SelectionCriteria: { AdGroupIds: [groupId] },
        FieldNames: ["Id", "Keyword", "AdGroupId", "CampaignId", "State"],
        Page: { Limit: 100, Offset: offset },
      });
      const parsedPage = pageSchema.safeParse(raw);
      if (!parsedPage.success) throw new DirectError("Директ вернул неполные сведения об условиях показа.");
      const result = parsedPage.data;
      for (const keyword of result.Keywords) {
        if (keyword.CampaignId !== campaignId || keyword.AdGroupId !== groupId) throw new DirectError("Директ вернул условия другой кампании или группы.");
        if (seen.has(keyword.Id)) throw new DirectError("Директ вернул повтор номера условия показа.");
        seen.add(keyword.Id);
        if (keyword.Keyword === "---autotargeting") matches.push(keyword);
      }
      if (result.LimitedBy === undefined) {
        if (matches.length !== 1) throw new DomainError("Нужен ровно один автоматический подбор аудитории. Требуется сверка группы в Директе.", 409);
        const match = matches[0]!;
        return {
          keywordId: match.Id, observedState: match.State,
          update: { Keywords: [{ Id: match.Id, AutotargetingSettings: {
            Categories: { Exact: "YES" as const, Narrow: "YES" as const, Alternative: "YES" as const, Accessory: "YES" as const, Broader: "YES" as const },
            BrandOptions: { WithoutBrands: "YES" as const, WithAdvertiserBrand: "YES" as const, WithCompetitorsBrand: "YES" as const },
          } }] },
        };
      }
      if (result.Keywords.length === 0 || result.LimitedBy !== offset + result.Keywords.length) throw new DirectError("Директ вернул неполную последовательность условий показа.");
      offset = result.LimitedBy;
    }
    throw new DirectError("Не удалось получить полный список условий показа. Изменения не подготовлены.");
  }
}
