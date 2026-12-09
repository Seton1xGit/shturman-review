import { z } from "zod";
import { toDirectMicros } from "../budgeting/money";
import { DomainError } from "../errors";
import { planCampaignBudget, todayInTimeZone, type CampaignBudgetInput } from "./budget-plan";

const settingsSchema = z.object({ name: z.string().trim().min(2).max(200), timeZone: z.string().min(1).max(100), counterId: z.number().int().positive().max(2147483647) });
type PeriodBudget = { SpendLimit: number; StartDate: string; EndDate: string; AutoContinue: "NO" };
type Strategy = { BiddingStrategyType: "SERVING_OFF" | "WB_MAXIMUM_CLICKS"; WbMaximumClicks?: { CustomPeriodBudget: PeriodBudget } };
type Campaign = {
  Name: string; StartDate: string; EndDate: string; TimeZone: string;
  UnifiedCampaign: { BiddingStrategy: { Search: Strategy; Network: Strategy }; CounterIds: { Items: number[] }; AttributionModel: "AUTO"; Settings: { Option: string; Value: "YES" | "NO" }[] };
};
/** Prepares data only. It never creates, moderates or starts an external campaign. */
export function prepareCampaignRequests(input: CampaignBudgetInput, settings: { name: string; timeZone: string; counterId: number }) {
  const parsed = settingsSchema.safeParse(settings);
  if (!parsed.success) throw new DomainError("Нужны название кампании, часовой пояс и проверенный счётчик Метрики");
  todayInTimeZone(parsed.data.timeZone); // Validate the zone; the caller supplies the server-derived local day.
  const plan = planCampaignBudget(input);
  const requests: { Campaigns: Campaign[] }[] = plan.allocations.map(part => {
    const micros = toDirectMicros(part.netKopecks);
    if (micros > BigInt(Number.MAX_SAFE_INTEGER)) throw new DomainError("Сумма слишком велика для точного запроса к площадке");
    const enabled: Strategy = { BiddingStrategyType: "WB_MAXIMUM_CLICKS", WbMaximumClicks: { CustomPeriodBudget: { SpendLimit: Number(micros), StartDate: plan.startsOn, EndDate: plan.endsOn, AutoContinue: "NO" } } };
    const disabled: Strategy = { BiddingStrategyType: "SERVING_OFF" };
    return { Campaigns: [{
      Name: `${parsed.data.name} · ${part.channel === "search" ? "Поиск" : "Рекламная сеть"}`,
      StartDate: plan.startsOn, EndDate: plan.endsOn, TimeZone: parsed.data.timeZone,
      UnifiedCampaign: {
        BiddingStrategy: { Search: part.channel === "search" ? enabled : disabled, Network: part.channel === "network" ? enabled : disabled },
        CounterIds: { Items: [parsed.data.counterId] }, AttributionModel: "AUTO",
        Settings: [{ Option: "ADD_METRICA_TAG", Value: "YES" }, { Option: "ENABLE_SITE_MONITORING", Value: "YES" }, { Option: "ALTERNATIVE_TEXTS_ENABLED", Value: "NO" }],
      },
    }] };
  });
  return { plan, requests };
}
