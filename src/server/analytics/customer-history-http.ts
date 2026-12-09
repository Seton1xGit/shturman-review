import { getPool } from "../db";
import { DomainError } from "../errors";
import { CustomerHistory } from "./customer-history";

export function customerHistoryService() {
  const key = process.env.TOKEN_ENCRYPTION_KEY;
  if (!key) throw new DomainError("История клиента временно недоступна. Проверьте настройку сервиса.", 503);
  return new CustomerHistory(getPool(), key);
}
