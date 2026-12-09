import { z } from "zod";
import { responsiveAdRequest } from "../campaigns/responsive-ad";
import { adIdSchema, type AdId } from "./direct-identifiers";
import { DirectClient, DirectError } from "./yandex-direct";

const id = z.number().int().positive().safe();
export const draftAdSchema = z.object({ Ads: z.tuple([z.object({
  AdGroupId: id, ResponsiveAd: z.object({ Titles: z.array(z.string()).min(1).max(7), Texts: z.array(z.string()).min(1).max(3), Href: z.string() }).strict(),
}).strict()]) }).strict().superRefine((request, context) => {
  const ad = request.Ads[0];
  try { responsiveAdRequest({ groupId: ad.AdGroupId, titles: ad.ResponsiveAd.Titles, texts: ad.ResponsiveAd.Texts, href: ad.ResponsiveAd.Href }); }
  catch { context.addIssue({ code: "custom", message: "Объявление не прошло проверку текста и адреса." }); }
});
export type DraftAd = z.infer<typeof draftAdSchema>;
const nullableItems = z.object({ Items: z.array(z.unknown()) }).nullable();
const rowSchema = z.object({
  Id: adIdSchema, CampaignId: id, AdGroupId: id, Type: z.string(),
  Status: z.enum(["DRAFT", "MODERATION", "PREACCEPTED", "ACCEPTED", "REJECTED", "UNKNOWN"]),
  State: z.enum(["OFF", "ON", "SUSPENDED", "OFF_BY_MONITORING", "ARCHIVED", "UNKNOWN"]),
  ResponsiveAd: z.object({
    Titles: z.array(z.object({ Title: z.string() })).min(1).max(7), Texts: z.array(z.object({ Text: z.string() })).min(1).max(3), Href: z.string().nullable(),
    DisplayUrlPath: z.string().nullable(), SitelinkSetId: id.nullable(), AdImages: nullableItems, VideoExtensions: nullableItems,
    PriceExtension: z.record(z.string(), z.unknown()).nullable(), BusinessId: id.nullable(), AdExtensions: z.array(z.unknown()).nullable(),
  }).optional(),
});
type AdRow = z.infer<typeof rowSchema>;
const bad = () => new DirectError("Директ не подтвердил единственный черновик с точным текстом и адресом. Нужна проверка.");
function sameStrings(actual: string[], expected: string[]) {
  return new Set(actual).size === actual.length && new Set(expected).size === expected.length && actual.length === expected.length && expected.every(value => actual.includes(value));
}

export class DirectAdInventory {
  constructor(private readonly client: DirectClient) {}

  async all(campaignId: number): Promise<AdRow[]> {
    const selected = id.parse(campaignId), rows: AdRow[] = [], seen = new Set<string>();
    let offset = 0;
    for (let page = 0; page < 100; page++) {
      const raw = await this.client.call("ads", "get", {
        SelectionCriteria: { CampaignIds: [selected] }, FieldNames: ["Id", "CampaignId", "AdGroupId", "Type", "Status", "State"],
        ResponsiveAdFieldNames: ["Titles", "Texts", "Href", "DisplayUrlPath", "SitelinkSetId", "AdImages", "VideoExtensions", "PriceExtension", "BusinessId", "AdExtensions"],
        Page: { Limit: 100, Offset: offset },
      });
      const empty = raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length === 0;
      const parsed = z.object({ Ads: z.array(rowSchema).max(100), LimitedBy: id.optional() }).safeParse(empty ? { Ads: [] } : raw);
      if (!parsed.success) throw bad();
      for (const row of parsed.data.Ads) {
        if (row.CampaignId !== selected || seen.has(String(row.Id))) throw bad();
        seen.add(String(row.Id)); rows.push(row);
      }
      if (parsed.data.LimitedBy === undefined) return rows;
      if (!parsed.data.Ads.length || parsed.data.LimitedBy !== offset + parsed.data.Ads.length) throw bad();
      offset = parsed.data.LimitedBy;
    }
    throw bad();
  }

  async find(campaignId: number, input: DraftAd, knownId?: AdId) {
    const expected = draftAdSchema.parse(input).Ads[0], rows = await this.all(campaignId);
    if (!rows.length) return null;
    if (rows.length !== 1) throw bad();
    const row = rows[0]!, material = row.ResponsiveAd;
    if ((knownId !== undefined && String(row.Id) !== String(adIdSchema.parse(knownId))) || row.AdGroupId !== expected.AdGroupId || row.Type !== "RESPONSIVE_AD" || row.Status !== "DRAFT" || row.State !== "OFF" || !material) throw bad();
    if (!this.matches(row, input, knownId)) throw bad();
    return row;
  }

  matches(row: AdRow, input: DraftAd, knownId?: AdId): boolean {
    const expected = draftAdSchema.parse(input).Ads[0], material = row.ResponsiveAd;
    if ((knownId !== undefined && String(row.Id) !== String(adIdSchema.parse(knownId))) || row.AdGroupId !== expected.AdGroupId || row.Type !== "RESPONSIVE_AD" || !material) return false;
    if (!sameStrings(material.Titles.map(item => item.Title), expected.ResponsiveAd.Titles) || !sameStrings(material.Texts.map(item => item.Text), expected.ResponsiveAd.Texts) || material.Href === null) return false;
    try { if (new URL(material.Href).href !== new URL(expected.ResponsiveAd.Href).href) return false; } catch { return false; }
    if (material.DisplayUrlPath || material.SitelinkSetId !== null || material.AdImages?.Items.length || material.VideoExtensions?.Items.length || material.PriceExtension != null || material.BusinessId !== null || material.AdExtensions?.length) return false;
    return true;
  }
}
