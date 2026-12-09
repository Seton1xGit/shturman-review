import { getPool } from "../db";
import { DomainError } from "../errors";
import { CustomerProjections } from "./customer-projections";

export function customerProjectionStatusService() {
  const key = process.env.TOKEN_ENCRYPTION_KEY;
  if (!key) throw new DomainError("Состояние передачи оплаты временно недоступно. Проверьте настройку сервиса.", 503);
  return new CustomerProjections(getPool(), key);
}
