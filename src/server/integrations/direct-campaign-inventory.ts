import { z } from "zod";
import { adIdSchema, type AdId } from "./direct-identifiers";
import { DirectClient, DirectError } from "./yandex-direct";
import type { ExecutionCampaign } from "../campaigns/execution-store";

const id = z.number().int().positive().safe();
const name = z.string().min(1).max(255).refine(value => !/[\x00-\x1f\x7f]/.test(value));
const rowSchema = z.object({
  Id: id, Name: name, Type: z.literal("UNIFIED_CAMPAIGN"), Currency: z.string().min(1).max(10),
  StartDate: z.iso.date(), EndDate: z.iso.date().nullable(), TimeZone: z.string().min(1).max(100),
  State: z.enum(["OFF", "ON", "SUSPENDED", "ENDED", "ARCHIVED", "CONVERTED", "UNKNOWN"]),
  Status: z.enum(["DRAFT", "MODERATION", "ACCEPTED", "REJECTED", "UNKNOWN"]),
  Statistics: z.unknown(), UnifiedCampaign: z.unknown(),
});
const pageSchema = z.object({ Campaigns: z.array(rowSchema).max(100), LimitedBy: id.optional() });
const periodSchema = z.object({ SpendLimit: id, StartDate: z.iso.date(), EndDate: z.iso.date(), AutoContinue: z.enum(["YES", "NO"]) });
const strategySchema = z.object({
  BiddingStrategyType: z.string(),
  WbMaximumClicks: z.object({ CustomPeriodBudget: periodSchema.nullable(), BudgetType: z.string().nullable().optional(), BidCeiling: z.number().nullable().optional() }).nullable().optional(),
  BudgetIncreasePercent: z.number().nullable().optional(),
});
const unifiedSchema = z.object({
  BiddingStrategy: z.object({ Search: strategySchema, Network: strategySchema }),
  CounterIds: z.object({ Items: z.array(id).max(10) }).nullable(),
  AttributionModel: z.string(),
  Settings: z.array(z.object({ Option: z.string(), Value: z.enum(["YES", "NO"]) })).max(100),
  PackageBiddingStrategy: z.unknown(),
});
type CampaignRow = z.infer<typeof rowSchema>;
const fields = ["Id", "Name", "Type", "Currency", "StartDate", "EndDate", "TimeZone", "State", "Status", "Statistics"];
const unifiedFields = ["BiddingStrategy", "CounterIds", "AttributionModel", "Settings", "PackageBiddingStrategy"];
const bad = () => new DirectError("Не удалось получить полные и однозначные сведения о кампании Директа.");
const sameIds = (a: number[], b: number[]) => new Set(a).size === a.length && new Set(b).size === b.length && [...a].sort((x,y)=>x-y).join(",") === [...b].sort((x,y)=>x-y).join(",");

export class DirectCampaignInventory {
  constructor(private readonly client: DirectClient) {}

  private async page(selection: Record<string, unknown>, offset: number) {
    const raw = await this.client.call("campaigns", "get", { SelectionCriteria: selection, FieldNames: fields, UnifiedCampaignFieldNames: unifiedFields, Page: { Limit: 100, Offset: offset } });
    const result = pageSchema.safeParse(raw);
    if (!result.success) throw bad();
    return result.data;
  }

  async all(): Promise<CampaignRow[]> {
    const rows: CampaignRow[] = [], seen = new Set<number>();
    let offset = 0;
    for (let page = 0; page < 100; page++) {
      const result = await this.page({ Types: ["UNIFIED_CAMPAIGN"] }, offset);
      for (const row of result.Campaigns) { if (seen.has(row.Id)) throw bad(); seen.add(row.Id); rows.push(row); }
      if (result.LimitedBy === undefined) return rows;
      if (!result.Campaigns.length || result.LimitedBy !== offset + result.Campaigns.length) throw bad();
      offset = result.LimitedBy;
    }
    throw new DirectError("Список кампаний слишком большой для полной сверки. Нужна отдельная проверка.");
  }

  async byId(value: number): Promise<CampaignRow | null> {
    const selected = id.parse(value), result = await this.page({ Ids: [selected] }, 0);
    if (result.LimitedBy !== undefined || result.Campaigns.length > 1 || result.Campaigns.some(row => row.Id !== selected)) throw bad();
    return result.Campaigns[0] ?? null;
  }

  /** Minimal exact read for protective stops; OFF is not an explicit suspension. */
  async stateById(value: AdId) {
    const selected = adIdSchema.parse(value);
    const raw = await this.client.call("campaigns", "get", { SelectionCriteria: { Ids: [selected] }, FieldNames: ["Id", "State"], Page: { Limit: 1, Offset: 0 } });
    const result = z.object({ Campaigns: z.array(z.object({ Id: adIdSchema, State: z.enum(["ON", "OFF", "SUSPENDED", "ENDED", "ARCHIVED"]) })).length(1), LimitedBy: z.never().optional() }).safeParse(raw);
    if (!result.success || String(result.data.Campaigns[0]!.Id) !== String(selected)) throw bad();
    return { id: String(result.data.Campaigns[0]!.Id), state: result.data.Campaigns[0]!.State };
  }

  async find(expected: ExecutionCampaign, currency: string, knownId?: number) {
    const rows = knownId === undefined ? await this.all() : [(await this.byId(knownId))].filter((row): row is CampaignRow => row !== null);
    const matches = rows.filter(row => row.Name === expected.Name);
    if (matches.length > 1) throw bad();
    const found = matches[0];
    if (!found) { if (knownId !== undefined && rows.length) throw bad(); return null; }
    if (!this.matches(found, expected, currency)) throw bad();
    return found;
  }

  matches(row: CampaignRow, expected: ExecutionCampaign, currency: string): boolean {
    if (row.Currency !== currency || row.StartDate !== expected.StartDate || row.EndDate !== expected.EndDate || row.TimeZone !== expected.TimeZone || ["UNKNOWN", "CONVERTED"].includes(row.State) || row.Status === "UNKNOWN") return false;
    const parsed = unifiedSchema.safeParse(row.UnifiedCampaign);
    if (!parsed.success || parsed.data.PackageBiddingStrategy !== null) return false;
    const actual = parsed.data;
    if (actual.AttributionModel !== expected.UnifiedCampaign.AttributionModel || !actual.CounterIds || !sameIds(actual.CounterIds.Items, expected.UnifiedCampaign.CounterIds.Items)) return false;
    const options = new Map(actual.Settings.map(setting => [setting.Option, setting.Value]));
    if (options.size !== actual.Settings.length || expected.UnifiedCampaign.Settings.some(setting => options.get(setting.Option) !== setting.Value)) return false;
    for (const channel of ["Search", "Network"] as const) {
      const current = actual.BiddingStrategy[channel], wanted = expected.UnifiedCampaign.BiddingStrategy[channel];
      if (current.BiddingStrategyType !== wanted.BiddingStrategyType || (current.BudgetIncreasePercent ?? 0) !== 0) return false;
      if (wanted.BiddingStrategyType === "WB_MAXIMUM_CLICKS") {
        const clicks = current.WbMaximumClicks, budget = clicks?.CustomPeriodBudget, target = wanted.WbMaximumClicks.CustomPeriodBudget;
        if (!budget || (clicks?.BudgetType !== undefined && clicks.BudgetType !== null && clicks.BudgetType !== "CUSTOM_PERIOD_BUDGET") || clicks?.BidCeiling != null) return false;
        if (budget.SpendLimit !== target.SpendLimit || budget.StartDate !== target.StartDate || budget.EndDate !== target.EndDate || budget.AutoContinue !== "NO") return false;
      }
    }
    return true;
  }

  unservedDraft(campaign: CampaignRow): boolean {
    const statistics = z.object({ Clicks: z.number().int().nonnegative().safe(), Impressions: z.number().int().nonnegative().safe() }).safeParse(campaign.Statistics);
    if (!statistics.success) throw bad();
    return campaign.State === "OFF" && campaign.Status === "DRAFT" && statistics.data.Clicks === 0 && statistics.data.Impressions === 0;
  }

  async emptyAndUnserved(campaign: CampaignRow): Promise<boolean> {
    const statistics = z.object({ Clicks: z.number().int().nonnegative().safe(), Impressions: z.number().int().nonnegative().safe() }).safeParse(campaign.Statistics);
    if (!statistics.success) throw bad();
    if (statistics.data.Clicks || statistics.data.Impressions) return false;
    const raw = await this.client.call("ads", "get", { SelectionCriteria: { CampaignIds: [campaign.Id] }, FieldNames: ["Id", "CampaignId"], Page: { Limit: 1, Offset: 0 } });
    // Live Ads.get omits the empty collection. Accept precisely {}, after zero statistics and a scoped read.
    if (raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length === 0) return true;
    const parsed = z.object({ Ads: z.array(z.object({ Id: id, CampaignId: id })).max(1), LimitedBy: id.optional() }).safeParse(raw);
    if (!parsed.success || parsed.data.Ads.some(ad => ad.CampaignId !== campaign.Id) || (!parsed.data.Ads.length && parsed.data.LimitedBy !== undefined)) throw bad();
    return parsed.data.Ads.length === 0 && parsed.data.LimitedBy === undefined;
  }
}
