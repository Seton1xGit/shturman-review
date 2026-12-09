import { z } from "zod";
import { formatRubles } from "./format-money";

const maximum = 9223372036854775807n;
const count = z.string().refine(value => /^(?:0|[1-9][0-9]{0,18})$/.test(value) &&
  value === BigInt(value).toString() && BigInt(value) <= maximum);
const scopeReasons = ["direct_disconnected", "direct_expired", "invalid_connection", "unsupported_currency",
  "unresolved_campaigns", "different_account", "inventory_limit"] as const;
const providerReasons = ["provider_error", "report_expired"] as const;
const period = z.object({ startsOn: z.iso.date(), endsOn: z.iso.date(), timeZone: z.literal("Europe/Moscow") }).strict()
  .refine(value => {
    const days = (Date.parse(value.endsOn) - Date.parse(value.startsOn)) / 86400000;
    return Number.isInteger(days) && days >= 0 && days < 90;
  });
const snapshot = z.object({
  fetchedAt: z.iso.datetime(), includesVAT: z.literal(true), includesSubscriptionDiscount: z.literal(true),
  preliminary: z.literal(true), totals: z.object({ impressions: count, clicks: count, costKopecks: count }).strict(),
}).strict();
const statistics = z.object({
  version: z.literal(1), businessId: z.uuid(), period, currency: z.literal("RUB"),
  state: z.enum(["idle", "no_campaigns", "blocked", "pending", "ready", "failed"]),
  cycleId: z.uuid().nullable(), nextCheckAt: z.iso.datetime().nullable(),
  reasons: z.array(z.enum([...scopeReasons, ...providerReasons])).max(9)
    .refine(values => new Set(values).size === values.length),
  snapshot: snapshot.nullable(), canReleaseBudget: z.literal(false),
}).strict().refine(value => {
  switch (value.state) {
    case "ready":
      return value.snapshot !== null && value.cycleId !== null && value.nextCheckAt === null && value.reasons.length === 0;
    case "pending":
      return value.cycleId !== null && value.nextCheckAt !== null && value.reasons.every(reason => reason === "provider_error");
    case "failed":
      return value.cycleId !== null && value.nextCheckAt === null && value.reasons.length > 0 &&
        value.reasons.every(reason => providerReasons.some(allowed => allowed === reason));
    case "blocked":
      return value.cycleId === null && value.snapshot === null && value.nextCheckAt === null && value.reasons.length > 0 &&
        value.reasons.every(reason => scopeReasons.some(allowed => allowed === reason));
    case "idle":
    case "no_campaigns":
      return value.cycleId === null && value.snapshot === null && value.nextCheckAt === null && value.reasons.length === 0;
  }
});
const response = z.object({ statistics }).strict();
export type CampaignStatistics = z.infer<typeof statistics>;

export function parseCampaignStatistics(body: unknown, expected: { businessId: string; startsOn: string; endsOn: string }): CampaignStatistics {
  const parsed = response.safeParse(body);
  if (!parsed.success) throw new Error("Сервис вернул неполную статистику. Обновите страницу.");
  const value = parsed.data.statistics;
  if (value.businessId !== expected.businessId || value.period.startsOn !== expected.startsOn || value.period.endsOn !== expected.endsOn) {
    throw new Error("Бизнес или период статистики изменился. Обновите страницу.");
  }
  return value;
}

export function campaignStatisticsSummary(value: CampaignStatistics) {
  const saved = value.snapshot;
  const number = new Intl.NumberFormat("ru-RU");
  return {
    expenses: saved ? formatRubles(saved.totals.costKopecks) : null,
    impressions: saved ? number.format(BigInt(saved.totals.impressions)) : null,
    clicks: saved ? number.format(BigInt(saved.totals.clicks)) : null,
    receivedAt: saved?.fetchedAt ?? null,
    previousSnapshot: saved !== null && value.state !== "ready",
  };
}
