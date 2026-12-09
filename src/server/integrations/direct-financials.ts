import { z } from "zod";
import { DomainError } from "../errors";
import { DirectClient, DirectError } from "./yandex-direct";

const identifier = z.number().int().positive().safe();
const code = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
const campaignTypes = z.union([code, z.array(code).min(1).max(50).refine(items => new Set(items).size === items.length)]);
const accountSchema = z.object({
  Clients: z.array(z.object({
    ClientId: identifier, CountryId: identifier, Currency: currency,
    Type: z.enum(["CLIENT", "SUBCLIENT", "AGENCY"]), Archived: z.enum(["YES", "NO"]),
    VatRate: z.number().min(0).max(100).nullable(),
    ForbiddenPlatform: z.enum(["SEARCH", "NETWORK", "NONE"]), AvailableCampaignTypes: campaignTypes,
    Grants: z.array(z.object({ Privilege: code, Value: z.enum(["YES", "NO"]) })).max(50)
      .refine(grants => new Set(grants.map(grant => grant.Privilege)).size === grants.length),
  })).length(1),
});
const dictionarySchema = z.object({
  Currencies: z.array(z.object({
    Currency: currency,
    Properties: z.array(z.object({ Name: z.string().min(1).max(128), Value: z.string().max(512) })).max(200)
      .refine(items => new Set(items.map(item => item.Name)).size === items.length),
  })).min(1).max(100).refine(items => new Set(items.map(item => item.Currency)).size === items.length),
});

export type DirectFinancialSnapshot = {
  clientId: string; countryId: number; currency: "RUB"; type: "CLIENT" | "SUBCLIENT";
  vat: { raw: number | null; unit: "unverified" };
  channels: ("search" | "network")[];
  limits: { minDailyBudgetForPeriodMicros: bigint; maxDailyBudgetForPeriodMicros: bigint; minimumWeeklySpendLimitMicros: bigint };
};

function moneyProperty(properties: Map<string, string>, name: string): bigint {
  const raw = properties.get(name);
  if (!raw || !/^[1-9]\d{0,18}$/.test(raw)) throw new DirectError("Директ не сообщил точные денежные ограничения.");
  const value = BigInt(raw);
  if (value > 9223372036854775807n) throw new DirectError("Директ вернул денежное ограничение за пределами допустимого формата.");
  return value;
}

/** Fresh read-only facts, not a launch authorization or an assumed VAT conversion. */
export class DirectFinancials {
  constructor(private readonly client: DirectClient) {}

  async read(expectedClientId: string): Promise<DirectFinancialSnapshot> {
    if (typeof expectedClientId !== "string" || !/^[1-9]\d{0,15}$/.test(expectedClientId) || BigInt(expectedClientId) > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new DomainError("Нужен проверенный номер подключённого кабинета.");
    }
    const rawAccount = await this.client.call("clients", "get", {
      FieldNames: ["ClientId", "CountryId", "Currency", "Type", "Archived", "VatRate", "ForbiddenPlatform", "AvailableCampaignTypes", "Grants"],
    });
    const parsedAccount = accountSchema.safeParse(rawAccount);
    if (!parsedAccount.success) throw new DirectError("Директ вернул неполные финансовые сведения о кабинете.");
    const account = parsedAccount.data.Clients[0]!;
    if (String(account.ClientId) !== expectedClientId) throw new DomainError("Изменился рекламный кабинет. Подключите нужный кабинет заново.", 409);
    if (account.Type === "AGENCY") throw new DomainError("Подключите собственный кабинет рекламодателя вместо кабинета агентства.", 409);
    if (account.Archived === "YES") throw new DomainError("Кабинет находится в архиве.", 409);
    if (account.Currency !== "RUB") throw new DomainError("Для этой подготовки нужен рублёвый кабинет.", 409);
    // Agency grants constrain SUBCLIENT access; they do not prove user-level access.
    if (account.Type === "SUBCLIENT" && !account.Grants.some(grant => grant.Privilege === "EDIT_CAMPAIGNS" && grant.Value === "YES")) throw new DomainError("Агентство не предоставило клиенту право изменения кампаний.", 409);
    const types = typeof account.AvailableCampaignTypes === "string" ? [account.AvailableCampaignTypes] : account.AvailableCampaignTypes;
    if (!types.includes("UNIFIED_CAMPAIGN")) throw new DomainError("Для кабинета недоступна единая рекламная кампания.", 409);

    const rawDictionary = await this.client.call("dictionaries", "get", { DictionaryNames: ["Currencies"] });
    const parsedDictionary = dictionarySchema.safeParse(rawDictionary);
    if (!parsedDictionary.success) throw new DirectError("Директ вернул неполный справочник валют.");
    const entry = parsedDictionary.data.Currencies.find(item => item.Currency === account.Currency);
    if (!entry) throw new DirectError("В справочнике Директа нет валюты подключённого кабинета.");
    const properties = new Map(entry.Properties.map(item => [item.Name, item.Value]));
    const limits = {
      minDailyBudgetForPeriodMicros: moneyProperty(properties, "MinDailyBudgetForPeriod"),
      maxDailyBudgetForPeriodMicros: moneyProperty(properties, "MaxDailyBudgetForPeriod"),
      minimumWeeklySpendLimitMicros: moneyProperty(properties, "MinimumWeeklySpendLimit"),
    };
    if (limits.minDailyBudgetForPeriodMicros > limits.maxDailyBudgetForPeriodMicros) throw new DirectError("Директ вернул противоречивые денежные ограничения.");
    return {
      clientId: String(account.ClientId), countryId: account.CountryId, currency: "RUB", type: account.Type,
      vat: { raw: account.VatRate, unit: "unverified" },
      channels: account.ForbiddenPlatform === "SEARCH" ? ["network"] : account.ForbiddenPlatform === "NETWORK" ? ["search"] : ["search", "network"],
      limits,
    };
  }
}
