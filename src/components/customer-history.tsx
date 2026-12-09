"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { customerHistoryCommand, customerHistoryPage, customerHistoryPerson } from "../lib/customer-history";
import { customerPaymentTime } from "../lib/customer-history-text";
import { ledgerError, ledgerFetch, ledgerScope, LedgerRequestError } from "../lib/ledger-client";

const labels = { unknown: "Не знаю", new: "Впервые пришёл по первой заявке", existing: "Был клиентом раньше" };
type Command = z.infer<typeof customerHistoryCommand>;
type History = z.infer<typeof customerHistoryPage>;
export function CustomerHistoryPanel({ businessId, personId, testMode, blocked, onBusy }: { businessId: string; personId: string; testMode: boolean; blocked: boolean; onBusy: (busy: boolean) => void }) {
  const [data, setData] = useState<History | null>(null), [error, setError] = useState(""), [loading, setLoading] = useState(false), [fresh, setFresh] = useState(false), [sending, setSending] = useState(false), [uncertain, setUncertain] = useState(false), [choice, setChoice] = useState("");
  const holdsLock = useRef(false);
  const alive = useRef(true), sequence = useRef(0), command = useRef<Command | null>(null), writing = useRef(false);
  const load = useCallback(async function loadPage(cursor?: string | null, expectedRevision?: number): Promise<void> {
    const id = ++sequence.current; setLoading(true); setFresh(false);
    try {
      const result = await ledgerFetch(`/api/analytics/customer-history?${ledgerScope(businessId, testMode, { personId, ...(cursor ? { cursor } : {}) })}`, customerHistoryPage);
      if (result.businessId !== businessId || result.person.personId !== personId || result.person.testMode !== testMode) throw Error("История не подходит выбранному клиенту.");
      if (cursor && result.person.revision !== expectedRevision) { if (alive.current && id === sequence.current) await loadPage(); return; }
      if (alive.current && id === sequence.current) {
        setData(old => cursor && old?.person.revision === result.person.revision ? { ...result, changes: [...old.changes, ...result.changes.filter(change => !old.changes.some(previous => previous.id === change.id))] } : result);
        setFresh(true); setChoice("");
      }
    } catch (failure) { if (alive.current && id === sequence.current) setError(ledgerError(failure)); }
    finally { if (alive.current && id === sequence.current) setLoading(false); }
  }, [businessId, personId, testMode]);
  useEffect(() => {
    const requests = sequence; alive.current = true;
    void Promise.resolve().then(() => { if (alive.current) return load(); });
    return () => { alive.current = false; requests.current++; if (holdsLock.current) onBusy(false); };
  }, [load, onBusy]);
  async function send(next?: Command) {
    if (writing.current || blocked) return;
    if (next) command.current = next;
    if (!command.current) return;
    writing.current = true; setSending(true); holdsLock.current = true; onBusy(true); setError("");
    try {
      const result = await ledgerFetch("/api/analytics/customer-history", z.object({ person: customerHistoryPerson }).strict(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ businessId, command: command.current }) });
      if (result.person.personId !== personId || result.person.testMode !== testMode) throw Error("Ответ не подходит выбранному клиенту.");
      command.current = null;
      if (alive.current) { setUncertain(false); holdsLock.current = false; onBusy(false); await load(); }
    } catch (failure) {
      if (alive.current) {
        if (failure instanceof LedgerRequestError && failure.status < 500) { command.current = null; holdsLock.current = false; onBusy(false); setFresh(false); }
        setUncertain(Boolean(command.current)); setError(ledgerError(failure));
      }
    } finally { writing.current = false; if (alive.current) setSending(false); }
  }
  const person = data?.person, disabled = blocked || sending || uncertain || loading || !fresh || !person;
  return <section className="ledger-person-history" aria-label="История клиента">
    <h5>Приходил ли этот клиент раньше?</h5>
    <p>Одна история для всех заявок с этим номером клиента. Подтверждение оплаты само по себе не означает, что клиент новый.</p>
    {loading && <p role="status">Проверяем первую оплату…</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {person && <>
      <p>История клиента: <strong>{person.applicability === "stale" ? "Нужно уточнить" : person.applicability === "no_payment" ? "Нет действующей оплаты" : person.applicability === "unknown" ? "Неизвестна" : labels[person.classification]}</strong></p>
      {person.firstPayment && <p>Первая учтённая оплата: {customerPaymentTime(person.firstPayment.paidAt)} (Москва). Заявка {person.firstLeadExternalId!.slice(-8).toUpperCase()}.</p>}
      {person.applicability === "stale" && <p className="ledger-warning">Первая оплата изменилась. Прежнее подтверждение не применяется, пока вы не уточните историю.</p>}
      {!fresh && !loading && <p className="ledger-warning">Не удалось подтвердить актуальное состояние. Обновите историю перед новым действием.</p>}
      <p className="draft-note">Это ваша запись об истории клиента. Связь с рекламой ещё не подтверждена; цена привлечения остаётся неизвестной.</p>
      {person.firstPayment && <form className="setup-form" onSubmit={event => {
        event.preventDefault(); if (disabled || !choice) return;
        void send({ action: "set_history", operationId: crypto.randomUUID(), personId, testMode, expectedRevision: person.revision, expectedFirstPayment: person.firstPayment, classification: z.enum(["unknown", "new", "existing"]).parse(choice) });
      }}><label>Что известно о клиенте<select required value={choice} disabled={disabled} onChange={event => setChoice(event.target.value)}><option value="" disabled>Выберите ответ</option><option value="new">Впервые пришёл по первой заявке</option><option value="existing">Был клиентом раньше</option><option value="unknown">Не знаю</option></select></label><button className="primary-button" type="submit" disabled={disabled || !choice}>Сохранить историю клиента</button></form>}
      <h5>Изменения истории клиента</h5>
      {data.changes.length ? <ol className="ledger-history">{data.changes.map(change => <li key={change.id}><time dateTime={change.createdAt}>{customerPaymentTime(change.createdAt)} (Москва)</time><p>{change.kind === "undo" ? "Владелец отменил последнее уточнение." : "Владелец уточнил историю."} {labels[change.before.classification]} → {labels[change.after.classification]}.{change.after.firstPayment && ` Оплата ${customerPaymentTime(change.after.firstPayment.paidAt)} (Москва).`}</p></li>)}</ol> : <p>Историю ещё не уточняли.</p>}
      {data.nextCursor && <button className="text-button" type="button" disabled={disabled} onClick={() => void load(data.nextCursor, person.revision)}>Ещё уточнения клиента</button>}
      {person.latestChangeId && <button className="text-button" type="button" disabled={disabled} onClick={() => void send({ action: "undo", operationId: crypto.randomUUID(), personId, testMode, expectedRevision: person.revision, expectedFirstPayment: person.firstPayment, changeId: person.latestChangeId! })}>Отменить последнее уточнение клиента</button>}
    </>}
    {uncertain && <p className="ledger-warning">Ответ о сохранении не получен. Повтор использует то же действие и не создаёт вторую запись.</p>}
    <div className="preparation-actions"><button className="text-button" type="button" disabled={blocked || sending || loading || uncertain} onClick={() => { setError(""); void load(); }}>Обновить историю клиента</button>{uncertain && <button className="primary-button" type="button" disabled={sending || blocked} onClick={() => void send()}>Повторить сохранение истории клиента</button>}</div>
    <p className="draft-note">Отмена здесь не снимает оплату и не удаляет переданные события Метрики.</p>
  </section>;
}
