import { DomainError } from "../errors";
import type { DirectFinancialSnapshot } from "../integrations/direct-financials";
import { campaignPeriodDays, campaignPeriodLength, type CampaignBudgetInput, type CampaignBudgetConstraints } from "./budget-plan";
import { prepareCampaignRequests } from "./direct-payload";

// Published country policy, not a generic conversion of the API's raw VatRate.
const policy = {
  id: "direct-ru-rub-2026-v1", reviewedOn: "2026-11-18", validThrough: "2026-12-31", vatBasisPoints: 2200,
  sources: [
    "https://yandex.ru/support/direct/ru/payments/faq",
    "https://yandex.ru/support/direct/ru/strategies/period-budget",
    "https://yandex.ru/dev/direct/doc/ru/dictionaries/get",
  ],
} as const;

export function directBudgetConstraints(
  snapshot: DirectFinancialSnapshot,
  input: Pick<CampaignBudgetInput, "startsOn" | "endsOn" | "today">,
  currentPeriod = false,
): CampaignBudgetConstraints {
  const days = currentPeriod ? campaignPeriodLength(input.startsOn, input.endsOn) : campaignPeriodDays(input);
  if (input.today < policy.reviewedOn || input.today > policy.validThrough || input.endsOn > policy.validThrough
    || (currentPeriod && (input.today < input.startsOn || input.today > input.endsOn))) {
    throw new DomainError("Для выбранного срока нужно обновить проверку налоговых правил Директа.", 409);
  }
  if (snapshot.countryId !== 225 || snapshot.currency !== "RUB" || snapshot.type !== "CLIENT" || snapshot.vat.raw !== 22) {
    throw new DomainError("Для этого кабинета ещё не подтверждены налоговые правила. Расчёт нельзя применять к другой стране или договору.", 409);
  }
  const minimumMicros = snapshot.limits.minDailyBudgetForPeriodMicros, maximumMicros = snapshot.limits.maxDailyBudgetForPeriodMicros;
  for (const amount of [minimumMicros, maximumMicros]) {
    if (typeof amount !== "bigint" || amount <= 0n || amount > 9223372036854775807n) throw new DomainError("Директ вернул неподтверждённые границы бюджета.", 409);
  }
  const dictionaryMinimum = (minimumMicros + 9999n) / 10000n, publishedMinimum = BigInt(Math.max(300, days * 50)) * 100n;
  const minimumNetKopecks = dictionaryMinimum > publishedMinimum ? dictionaryMinimum : publishedMinimum;
  const dictionaryMaximum = maximumMicros / 10000n, transportMaximum = BigInt(Number.MAX_SAFE_INTEGER) / 10000n;
  return { minimumNetKopecks, maximumNetKopecks: dictionaryMaximum < transportMaximum ? dictionaryMaximum : transportMaximum, channels: [...snapshot.channels] };
}

export function prepareDirectBudgetRequests(
  snapshot: DirectFinancialSnapshot,
  input: Pick<CampaignBudgetInput, "limitKopecks" | "startsOn" | "endsOn" | "today">,
  settings: Parameters<typeof prepareCampaignRequests>[1],
) {
  const constraints = directBudgetConstraints(snapshot, input);
  const prepared = prepareCampaignRequests({ ...input, currency: snapshot.currency, taxBasisPoints: policy.vatBasisPoints, constraints }, settings);
  return { ...prepared, constraints, policy: { ...policy, sources: [...policy.sources] },
    admission: { canSpend: false as const, otherCharges: "unverified" as const } };
}

export { policy as directBudgetPolicy };
