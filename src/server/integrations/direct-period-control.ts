import { DirectAdInventory, draftAdSchema } from "./direct-ad-inventory";
import { adIdSchema } from "./direct-identifiers";
import { createHash } from "node:crypto";
import { z } from "zod";
import { DomainError } from "../errors";
import { executionCampaignSchema, type ExecutionCampaign } from "../campaigns/execution-store";
import { todayInTimeZone } from "../campaigns/budget-plan";
import { DirectCampaignInventory } from "./direct-campaign-inventory";
import { mutateDirect } from "./direct-mutation";
import { DirectClient, UnknownMutationError } from "./yandex-direct";

const identifier = z.number().int().positive().safe();
const kind = z.enum(["moderate", "launch", "increase", "restore", "stop"]);
const ad = z.object({ id: adIdSchema, request: draftAdSchema }).strict();
const input = z.object({ operationId: z.uuid(), campaignId: identifier, kind,
  expected: executionCampaignSchema, targetSpendLimitMicros: identifier.optional(), ad: ad.optional() }).strict();
const planSchema = z.object({ operationId: z.uuid(), campaignId: identifier, kind,
  before: executionCampaignSchema, after: executionCampaignSchema, ad: ad.optional(),
  createdAt: z.iso.datetime(), expiresAt: z.iso.datetime(), requestHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

export type PeriodControlPlan = z.infer<typeof planSchema>;
export type PeriodControlObservation = "before" | "target" | "changed" | "moderating" | "rejected";
export type PeriodControlOutcome = { state: "verified" | "pending" | "unknown" | "rejected"; requestHash: string };
export type PeriodControlPermit = (request: { operationId: string; campaignId: number; requestHash: string;
  service: "campaigns" | "ads"; method: "resume" | "update" | "moderate" | "suspend"; params: unknown }) => Promise<void>;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b, "en"))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new DomainError("Неполное содержание изменения.", 409);
  return encoded;
}

function activePeriod(value: ExecutionCampaign) {
  const active = (["Search", "Network"] as const).filter(side => value.UnifiedCampaign.BiddingStrategy[side].BiddingStrategyType === "WB_MAXIMUM_CLICKS");
  if (active.length !== 1) throw new DomainError("Для управления нужен один рекламный канал с ограничением на период.", 409);
  const side = active[0]!, strategy = value.UnifiedCampaign.BiddingStrategy[side];
  if (strategy.BiddingStrategyType !== "WB_MAXIMUM_CLICKS") throw new DomainError("Изменилась стратегия кампании.", 409);
  const period = strategy.WbMaximumClicks.CustomPeriodBudget;
  if (period.AutoContinue !== "NO" || period.StartDate !== value.StartDate || period.EndDate !== value.EndDate) {
    throw new DomainError("Период кампании должен совпадать с пределом расходов, без автоматического продления.", 409);
  }
  return { side, period };
}

function request(plan: Pick<PeriodControlPlan, "kind" | "campaignId" | "after" | "ad">) {
  if (plan.kind === "moderate") {
    if (!plan.ad) throw new DomainError("Не подтверждено своё объявление для модерации.", 409);
    return { service: "ads" as const, method: "moderate" as const, params: { SelectionCriteria: { Ids: [plan.ad.id] } } };
  }
  if (plan.kind === "stop") return { service: "campaigns" as const, method: "suspend" as const, params: { SelectionCriteria: { Ids: [plan.campaignId] } } };
  if (plan.kind === "launch") return { service: "campaigns" as const, method: "resume" as const, params: { SelectionCriteria: { Ids: [plan.campaignId] } } };
  const { side, period } = activePeriod(plan.after);
  return { service: "campaigns" as const, method: "update" as const, params: { Campaigns: [{ Id: plan.campaignId, UnifiedCampaign: { BiddingStrategy: {
    [side]: { BiddingStrategyType: "WB_MAXIMUM_CLICKS", WbMaximumClicks: { CustomPeriodBudget: { ...period } } },
  } } }] } };
}

export function periodControlRequest(plan: PeriodControlPlan) {
  return request(planSchema.parse(plan));
}

function digest(plan: Omit<PeriodControlPlan, "requestHash">): string {
  return createHash("sha256").update(canonical({ ...plan, request: request(plan) })).digest("hex");
}

/** Platform adapter. The persistent worker must supply a one-use financial permit.
 * No provider success response is treated as confirmation of actual settings. */
export class DirectPeriodControl {
  private readonly inventory: DirectCampaignInventory;
  constructor(private readonly client: DirectClient, private readonly permit?: PeriodControlPermit,
    private readonly now: () => Date = () => new Date()) { this.inventory = new DirectCampaignInventory(client); }

  private validate(value: unknown): PeriodControlPlan {
    const plan = planSchema.parse(value), { requestHash, ...unsigned } = plan;
    if (digest(unsigned) !== requestHash) throw new DomainError("Содержание изменения не совпадает с сохранённым запросом.", 409);
    const before = activePeriod(plan.before), after = activePeriod(plan.after);
    const expected = structuredClone(plan.before), strategy = expected.UnifiedCampaign.BiddingStrategy[before.side];
    if (strategy.BiddingStrategyType !== "WB_MAXIMUM_CLICKS" || before.side !== after.side) throw new DomainError("Изменился рекламный канал.", 409);
    strategy.WbMaximumClicks.CustomPeriodBudget.SpendLimit = after.period.SpendLimit;
    if (canonical(expected) !== canonical(plan.after)) throw new DomainError("Разрешено изменить только сумму прежнего периода.", 409);
    if (["launch", "moderate", "stop"].includes(plan.kind) ? before.period.SpendLimit !== after.period.SpendLimit
      : plan.kind === "increase" ? after.period.SpendLimit <= before.period.SpendLimit
        : after.period.SpendLimit === before.period.SpendLimit) throw new DomainError("Сумма не соответствует назначению изменения.", 409);
    if (plan.kind === "moderate" && !plan.ad) throw new DomainError("Состав объявления не соответствует действию.", 409);
    return plan;
  }

  private currentPeriod(campaign: ExecutionCampaign, allowBeforeStart = false): void {
    const today = todayInTimeZone(campaign.TimeZone, this.now());
    if ((!allowBeforeStart && today < campaign.StartDate) || today > campaign.EndDate) throw new DomainError("Изменение нельзя отправить вне согласованного рекламного периода.", 409);
  }

  async prepare(value: unknown): Promise<PeriodControlPlan> {
    const data = input.parse(value), before = structuredClone(data.expected), { side, period } = activePeriod(before);
    const row = await this.inventory.byId(data.campaignId);
    if (!row || row.Name !== before.Name || !this.inventory.matches(row, before, "RUB")
      || !(data.kind === "moderate" ? ["DRAFT", "ACCEPTED"].includes(row.Status) : row.Status === "ACCEPTED")
      || !["ON", "OFF", "SUSPENDED"].includes(row.State)) throw new DomainError("Кампания изменилась или ещё не готова к этому действию.", 409);
    if (data.kind === "moderate") {
      if (!data.ad) throw new DomainError("Не сохранено объявление этой кампании.", 409);
      const inventory = new DirectAdInventory(this.client), rows = await inventory.all(data.campaignId);
      if (rows.length !== 1 || !inventory.matches(rows[0]!, data.ad.request, data.ad.id)
        || !["DRAFT", "ACCEPTED"].includes(rows[0]!.Status)) throw new DomainError("Объявление изменилось или уже проверяется Яндексом.", 409);
    } else if (data.ad && data.kind !== "stop") {
      const inventory = new DirectAdInventory(this.client), rows = await inventory.all(data.campaignId);
      if (rows.length !== 1 || !inventory.matches(rows[0]!, data.ad.request, data.ad.id) || rows[0]!.Status !== "ACCEPTED" || !["OFF", "ON"].includes(rows[0]!.State)) throw new DomainError("Одобренное объявление изменилось или остановлено отдельно.", 409);
    }
    const after = structuredClone(before), strategy = after.UnifiedCampaign.BiddingStrategy[side];
    if (strategy.BiddingStrategyType !== "WB_MAXIMUM_CLICKS") throw new DomainError("Изменилась стратегия кампании.", 409);
    if (data.kind === "launch" || data.kind === "moderate" || data.kind === "stop") {
      if (data.targetSpendLimitMicros !== undefined) throw new DomainError("Запуск не должен одновременно менять бюджет.", 409);
    } else {
      if (data.targetSpendLimitMicros === undefined || data.targetSpendLimitMicros === period.SpendLimit) throw new DomainError("Нужен новый подтверждённый предел расходов.", 409);
      strategy.WbMaximumClicks.CustomPeriodBudget.SpendLimit = data.targetSpendLimitMicros;
    }
    const now = this.now(), unsigned = { operationId: data.operationId, campaignId: data.campaignId, kind: data.kind,
      before, after, ...(data.ad ? { ad: structuredClone(data.ad) } : {}), createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + 300000).toISOString() };
    return this.validate({ ...unsigned, requestHash: digest(unsigned) });
  }

  async observe(value: unknown): Promise<PeriodControlObservation> {
    const plan = this.validate(value), row = await this.inventory.byId(plan.campaignId);
    if (!row || row.Name !== plan.before.Name || !["ON", "OFF", "SUSPENDED", "ENDED", "ARCHIVED"].includes(row.State)) return "changed";
    if (plan.kind === "moderate") {
      if (!plan.ad || !this.inventory.matches(row, plan.after, "RUB")) return "changed";
      const inventory = new DirectAdInventory(this.client), ads = await inventory.all(plan.campaignId);
      if (ads.length !== 1 || !inventory.matches(ads[0]!, plan.ad.request, plan.ad.id)) return "changed";
      if (ads[0]!.Status === "REJECTED" || row.Status === "REJECTED") return "rejected";
      if (ads[0]!.Status === "ACCEPTED" && row.Status === "ACCEPTED") return "target";
      if (ads[0]!.Status === "MODERATION" || row.Status === "MODERATION") return "moderating";
      return ads[0]!.Status === "DRAFT" && ["DRAFT", "ACCEPTED"].includes(row.Status) ? "before" : "changed";
    }
    if (plan.kind === "stop") {
      if (!this.inventory.matches(row, plan.after, "RUB")) return "changed";
      return ["SUSPENDED", "ENDED", "ARCHIVED"].includes(row.State) ? "target" : ["ON", "OFF"].includes(row.State) ? "before" : "changed";
    }
    if (row.Status !== "ACCEPTED") return "changed";
    if (plan.ad) {
      const inventory = new DirectAdInventory(this.client), ads = await inventory.all(plan.campaignId);
      if (ads.length !== 1 || !inventory.matches(ads[0]!, plan.ad.request, plan.ad.id) || ads[0]!.Status !== "ACCEPTED" || !["OFF", "ON"].includes(ads[0]!.State)) return "changed";
      if (plan.kind === "launch" && row.State === "ON" && ads[0]!.State !== "ON") return "changed";
    }
    if (this.inventory.matches(row, plan.after, "RUB") && (plan.kind !== "launch" || row.State === "ON")) return "target";
    return this.inventory.matches(row, plan.before, "RUB") ? "before" : "changed";
  }

  async send(value: unknown): Promise<PeriodControlOutcome> {
    const plan = this.validate(value), result = (state: PeriodControlOutcome["state"]) => ({ state, requestHash: plan.requestHash });
    if (plan.kind !== "stop") this.currentPeriod(plan.before, plan.kind === "moderate");
    const now = this.now().getTime();
    if (now < Date.parse(plan.createdAt) || now >= Date.parse(plan.expiresAt)) throw new DomainError("Проверка изменения устарела. Нужна новая подготовка.", 409);
    const observed = await this.observe(plan);
    if (observed === "target") return result("verified");
    if (observed === "rejected") return result("rejected");
    if (observed !== "before") throw new DomainError("Настройки площадки изменились. Старое действие не отправлено.", 409);
    if ((plan.kind !== "stop" && process.env.AD_SPENDING_ENABLED !== "true") || !this.permit) throw new DomainError("Запуск и изменение бюджета пока не разрешены.", 409);
    const action = request(plan);
    await this.permit(structuredClone({ operationId: plan.operationId, campaignId: plan.campaignId, requestHash: plan.requestHash, ...action }));
    // The persistent worker also guards the actual transport against revoked permits.
    try {
      const applied = (await mutateDirect(this.client, action.service, action.method, action.params, 1))[0]!;
      if (applied.status === "rejected") return result("rejected");
      if (applied.status !== "applied" || String(applied.id) !== String(plan.kind === "moderate" ? plan.ad!.id : plan.campaignId)) return result("unknown");
    } catch (error) {
      if (error instanceof UnknownMutationError) return result("unknown");
      throw error;
    }
    try { return result(await this.observe(plan) === "target" ? "verified" : "pending"); }
    catch { return result("unknown"); }
  }
}
