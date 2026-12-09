import { z } from "zod";
import { DirectClient, DirectError } from "./yandex-direct";

const id = z.number().int().positive().safe();
const name = z.string().min(1).max(255).refine(value => !/[\x00-\x1f\x7f]/.test(value));
export const draftGroupSchema = z.object({
  Name: name, CampaignId: id, RegionIds: z.array(id).min(1).max(50).refine(values => new Set(values).size === values.length),
  UnifiedAdGroup: z.object({ OfferRetargeting: z.literal("NO") }).strict(),
}).strict();
export type DraftGroup = z.infer<typeof draftGroupSchema>;
const rowSchema = z.object({
  Id: id, Name: name, CampaignId: id, Type: z.string(), Status: z.enum(["DRAFT", "MODERATION", "PREACCEPTED", "ACCEPTED", "REJECTED"]),
  RegionIds: z.array(z.number().int().safe()).min(1), RestrictedRegionIds: z.object({ Items: z.array(id) }).nullable(),
  NegativeKeywords: z.object({ Items: z.array(z.string()) }).nullable(), NegativeKeywordSharedSetIds: z.object({ Items: z.array(id) }).nullable(),
  TrackingParams: z.string().nullable(), UnifiedAdGroup: z.object({ OfferRetargeting: z.enum(["YES", "NO"]) }).optional(),
});
type GroupRow = z.infer<typeof rowSchema>;
const bad = () => new DirectError("Директ не подтвердил полный список или точные настройки группы. Нужна проверка.");

export class DirectGroupInventory {
  constructor(private readonly client: DirectClient) {}

  async all(campaignId: number): Promise<GroupRow[]> {
    const selected = id.parse(campaignId), rows: GroupRow[] = [], seen = new Set<number>();
    let offset = 0;
    for (let page = 0; page < 100; page++) {
      const raw = await this.client.call("adgroups", "get", {
        SelectionCriteria: { CampaignIds: [selected] },
        FieldNames: ["Id", "Name", "CampaignId", "Type", "Status", "RegionIds", "RestrictedRegionIds", "NegativeKeywords", "NegativeKeywordSharedSetIds", "TrackingParams"],
        UnifiedAdGroupFieldNames: ["OfferRetargeting"], Page: { Limit: 100, Offset: offset },
      });
      const empty = raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length === 0;
      const result = z.object({ AdGroups: z.array(rowSchema).max(100), LimitedBy: id.optional() }).safeParse(empty ? { AdGroups: [] } : raw);
      if (!result.success) throw bad();
      for (const row of result.data.AdGroups) {
        if (row.CampaignId !== selected || seen.has(row.Id)) throw bad();
        seen.add(row.Id); rows.push(row);
      }
      if (result.data.LimitedBy === undefined) return rows;
      if (!result.data.AdGroups.length || result.data.LimitedBy !== offset + result.data.AdGroups.length) throw bad();
      offset = result.data.LimitedBy;
    }
    throw bad();
  }

  async find(input: DraftGroup, knownId?: number) {
    const expected = draftGroupSchema.parse(input), rows = await this.all(expected.CampaignId);
    const matches = rows.filter(row => row.Name === expected.Name);
    if (matches.length > 1) throw bad();
    const found = matches[0];
    if (!found) { if (knownId !== undefined && rows.some(row => row.Id === knownId)) throw bad(); return null; }
    if ((knownId !== undefined && found.Id !== id.parse(knownId)) || found.Type !== "UNIFIED_AD_GROUP" || found.Status !== "DRAFT" || found.UnifiedAdGroup?.OfferRetargeting !== "NO") throw bad();
    const regions = new Set(found.RegionIds);
    if (regions.size !== found.RegionIds.length || regions.size !== expected.RegionIds.length || expected.RegionIds.some(value => !regions.has(value))) throw bad();
    if (found.RestrictedRegionIds?.Items.length || found.NegativeKeywords?.Items.length || found.NegativeKeywordSharedSetIds?.Items.length || found.TrackingParams) throw bad();
    return found;
  }
}
