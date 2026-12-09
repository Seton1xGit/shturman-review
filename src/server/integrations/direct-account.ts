import { z } from "zod";
import { DirectClient, DirectError } from "./yandex-direct";
import { DomainError } from "../errors";

const identitySchema = z.object({ ClientId: z.number().int().positive().safe(), Login: z.string().min(1).max(255).regex(/^[A-Za-z0-9_.@-]+$/), Type: z.enum(["CLIENT", "SUBCLIENT", "AGENCY"]), Archived: z.enum(["YES", "NO"]), Currency: z.string().regex(/^[A-Z]{3}$/).optional() });
export type DirectAccount = { clientId: string; login: string; currency: string; type: "CLIENT" | "SUBCLIENT" };

export async function readDirectAccount(token: string, fetcher: typeof fetch = fetch): Promise<DirectAccount> {
  let raw: unknown;
  try {
    raw = await new DirectClient({ token, fetcher }).call("clients", "get", { FieldNames: ["ClientId", "Login", "Currency", "Type", "Archived"] });
  } catch (error) {
    if (error instanceof DirectError) throw new DomainError("Не удалось проверить кабинет в Директе. Проверьте доступ приложения и начните подключение заново.", 502);
    throw error;
  }
  const parsed = z.object({ Clients: z.array(identitySchema).length(1) }).safeParse(raw);
  if (!parsed.success) throw new DomainError("Директ вернул неполные сведения о кабинете", 502);
  const account = parsed.data.Clients[0];
  if (!account) throw new DomainError("Директ не вернул кабинет", 502);
  if (account.Type === "AGENCY") throw new DomainError("Выбран кабинет агентства. Подключите собственный кабинет рекламодателя.", 409);
  if (account.Archived === "YES") throw new DomainError("Выбранный кабинет находится в архиве", 409);
  if (!account.Currency) throw new DomainError("Директ не сообщил валюту кабинета", 502);
  return { clientId: String(account.ClientId), login: account.Login, currency: account.Currency, type: account.Type };
}
