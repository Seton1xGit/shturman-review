import { z } from "zod";
import { grossAmount } from "../budgeting/money";
import { DomainError } from "../errors";
import { formatRubles } from "../../lib/format-money";

export type CampaignBudgetConstraints = {
  minimumNetKopecks: bigint; maximumNetKopecks: bigint; channels: ChannelBudget["channel"][];
};
const budgetConstraintsSchema = z.object({
  minimumNetKopecks: z.bigint().positive(), maximumNetKopecks: z.bigint().positive(),
  channels: z.array(z.enum(["search", "network"])).min(1).max(2).refine(items => new Set(items).size === items.length),
}).strict().refine(value => value.minimumNetKopecks <= value.maximumNetKopecks);

export type CampaignBudgetInput = {
  limitKopecks: bigint; currency: string; taxBasisPoints: number;
  startsOn: string; endsOn: string; today: string;
  constraints?: CampaignBudgetConstraints;
};
export type ChannelBudget = { channel: "search" | "network"; netKopecks: bigint; grossKopecks: bigint };
function day(value: string): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new DomainError("Укажите существующую календарную дату");
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) throw new DomainError("Укажите существующую календарную дату");
  return timestamp;
}
export function todayInTimeZone(timeZone: string, now: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
    const part = (type: string) => parts.find(item => item.type === type)?.value;
    const result = `${part("year")}-${part("month")}-${part("day")}`;
    day(result);
    return result;
  } catch { throw new DomainError("Не удалось определить дату в часовом поясе кампании"); }
}

/** Validate full calendar days independently of money and channel allocation. */
export function campaignPeriodLength(startsOn: string, endsOn: string): number {
  const days = (day(endsOn) - day(startsOn)) / 86400000 + 1;
  if (days < 1 || days > 90) throw new DomainError("Выберите от 1 до 90 полных дней, начиная не раньше завтра");
  return days;
}

export function campaignPeriodDays(input: Pick<CampaignBudgetInput, "startsOn" | "endsOn" | "today">): number {
  const start = day(input.startsOn), today = day(input.today), days = campaignPeriodLength(input.startsOn, input.endsOn);
  if (start <= today) throw new DomainError("Выберите от 1 до 90 полных дней, начиная не раньше завтра");
  return days;
}

/** Gross slices are allocated first so independent VAT rounding cannot exceed the owner's cap. */
export function planCampaignBudget(input: CampaignBudgetInput) {
  if (input.currency !== "RUB") throw new DomainError("Для этой подготовки нужен рублёвый кабинет. Другую валюту нельзя считать рублями.", 409);
  if (typeof input.limitKopecks !== "bigint" || input.limitKopecks <= 0n) throw new DomainError("Укажите положительный бюджет");
  if (!Number.isSafeInteger(input.taxBasisPoints) || input.taxBasisPoints < 0 || input.taxBasisPoints > 10000) throw new DomainError("Нужна проверенная ставка налога и начислений кабинета");
  try { grossAmount(input.limitKopecks, 0); } catch { throw new DomainError("Сумма бюджета слишком велика"); }
  const days = campaignPeriodDays(input);
  let constraints: CampaignBudgetConstraints | undefined;
  if (input.constraints !== undefined) {
    const parsed = budgetConstraintsSchema.safeParse(input.constraints);
    if (!parsed.success) throw new DomainError("Нужны корректные границы бюджета кампании и разрешённые каналы");
    try {
      grossAmount(parsed.data.minimumNetKopecks, 0);
      grossAmount(parsed.data.maximumNetKopecks, 0);
    } catch { throw new DomainError("Границы бюджета кампании слишком велики"); }
    constraints = parsed.data;
  }
  const minimumNet = constraints?.minimumNetKopecks ?? BigInt(Math.max(30000, days * 5000));
  let minimumGross: bigint;
  try { minimumGross = grossAmount(minimumNet, input.taxBasisPoints); }
  catch { throw new DomainError("Минимум кампании с начислениями превышает допустимую сумму"); }
  if (input.limitKopecks < minimumGross) throw new DomainError(`Для этого срока нужно не меньше ${formatRubles(minimumGross.toString())} с учётом указанной ставки начислений`);
  const ratio = BigInt(10000 + input.taxBasisPoints);
  const affordableNet = input.limitKopecks * 10000n / ratio;
  const maximumNet = constraints && constraints.maximumNetKopecks < affordableNet ? constraints.maximumNetKopecks : affordableNet;
  const maximumGross = grossAmount(maximumNet, input.taxBasisPoints);
  const allowed: ChannelBudget["channel"][] = constraints?.channels ?? ["search", "network"];
  const channels = (["search", "network"] as const).filter(channel => allowed.includes(channel));
  const count = channels.length === 1 || input.limitKopecks < minimumGross * 2n ? 1 : 2;
  const capacity = maximumGross * BigInt(count);
  const assignable = input.limitKopecks < capacity ? input.limitKopecks : capacity;
  const allocation = (channel: ChannelBudget["channel"], slice: bigint): ChannelBudget => {
    const netKopecks = slice * 10000n / ratio;
    return { channel, netKopecks, grossKopecks: grossAmount(netKopecks, input.taxBasisPoints) };
  };
  let allocations: ChannelBudget[];
  if (count === 1) allocations = [allocation(channels[0]!, assignable)];
  else {
    const preferred = minimumGross + (assignable - minimumGross * 2n) * 3n / 5n;
    const lower = assignable - maximumGross > minimumGross ? assignable - maximumGross : minimumGross;
    const upper = assignable - minimumGross < maximumGross ? assignable - minimumGross : maximumGross;
    const first = preferred < lower ? lower : preferred > upper ? upper : preferred;
    allocations = [allocation(channels[0]!, first), allocation(channels[1]!, assignable - first)];
  }
  const reserved = allocations.reduce((sum, part) => sum + part.grossKopecks, 0n);
  if (reserved > input.limitKopecks || allocations.some(part => part.netKopecks < minimumNet || part.netKopecks > maximumNet || !allowed.includes(part.channel))) throw new Error("Нарушено ограничение распределения бюджета");
  return { currency: "RUB" as const, startsOn: input.startsOn, endsOn: input.endsOn, days, taxBasisPoints: input.taxBasisPoints, limitKopecks: input.limitKopecks, allocations, unallocatedKopecks: input.limitKopecks - reserved };
}
