import { getPool } from "../db";
import { DomainError } from "../errors";
import { CustomerLedger } from "./customer-ledger";
import { ledgerQuery } from "../../lib/customer-ledger-api";

export function customerLedgerService() {
  const key = process.env.TOKEN_ENCRYPTION_KEY;
  if (!key) throw new DomainError("Учёт заявок временно недоступен. Проверьте настройку сервиса.", 503);
  return new CustomerLedger(getPool(), key);
}
export function customerLedgerQuery(request: Request, kind: "leads" | "customers" | "history") {
  try { return ledgerQuery(new URL(request.url).searchParams, kind); }
  catch { throw new DomainError("Выберите бизнес, режим и допустимые параметры списка."); }
}
export const ledgerResponse = (value: unknown) => Response.json(value, { headers: { "Cache-Control": "no-store" } });
