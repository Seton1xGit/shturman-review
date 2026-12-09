"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { customerProjectionStatus, describeProjectionStatus, type CustomerProjectionStatus } from "../lib/customer-projection-status";
import { customerPaymentTime } from "../lib/customer-history-text";
import { ledgerError, ledgerFetch, ledgerScope } from "../lib/ledger-client";

export function CustomerProjectionStatusPanel({ businessId, personId, customerReference, testMode, blocked, attributionConfirmed = false }: { businessId: string; personId: string; customerReference?: string; testMode: boolean; blocked: boolean; attributionConfirmed?: boolean }) {
  const [data, setData] = useState<CustomerProjectionStatus | null>(null), [error, setError] = useState(""), [loading, setLoading] = useState(true);
  const sequence = useRef(0), alive = useRef(true);
  const load = useCallback(async () => {
    const id = ++sequence.current; setLoading(true); setData(null); setError("");
    try {
      const result = await ledgerFetch(`/api/analytics/customer-projection-status?${ledgerScope(businessId, testMode, { personId })}`, customerProjectionStatus);
      if (result.businessId !== businessId || result.personId !== personId || result.testMode !== testMode) throw Error("Состояние не подходит выбранному клиенту.");
      if (alive.current && id === sequence.current) setData(result);
    } catch (failure) { if (alive.current && id === sequence.current) setError(ledgerError(failure)); }
    finally { if (alive.current && id === sequence.current) setLoading(false); }
  }, [businessId, personId, testMode]);
  useEffect(() => {
    const requests = sequence; let active = true; alive.current = true;
    if (!blocked) void Promise.resolve().then(() => { if (active) return load(); });
    return () => { active = false; alive.current = false; requests.current++; };
  }, [load, blocked]);
  const current = !blocked && !loading && data?.businessId === businessId && data.personId === personId && data.testMode === testMode ? data : null;
  return <section className="ledger-person-history" aria-label="Передача оплаты в Метрику">
    <h5>Передача оплаты в Метрику</h5>
    {customerReference && <p>Клиент: {customerReference}</p>}
    {(blocked || loading) && <p role="status">Проверяем актуальное состояние передачи…</p>}
    {current && <><p className={current.needsAttention ? "ledger-warning" : undefined}>{attributionConfirmed && current.state === "uploaded" ? "Метрика приняла загрузку оплаты. Результат проверки рекламного источника показан отдельно." : describeProjectionStatus(current)}</p>{current.updatedAt && <p className="draft-note">Последнее сохранённое изменение: {customerPaymentTime(current.updatedAt)} (Москва).</p>}</>}
    {!blocked && error && <p className="form-error" role="alert">Не удалось прочитать состояние передачи. Это не означает, что Метрика отклонила оплату. {error}</p>}
    <p className="draft-note">Передача оплаты не подтверждает её рекламный источник.</p>
    <button className="text-button" type="button" disabled={blocked || loading} onClick={() => void load()}>Обновить состояние передачи</button>
  </section>;
}
