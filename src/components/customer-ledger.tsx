"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { customerLeadView, type CustomerLead } from "../lib/customer-ledger";
import { ledgerHistory, ledgerList, ledgerPeople, type LedgerCommand, type LedgerHistory, type LedgerList, type LedgerPeople } from "../lib/customer-ledger-api";
import { ledgerError, ledgerFetch, ledgerScope, LedgerRequestError } from "../lib/ledger-client";
import { LeadInstallation } from "./lead-installation";
import { CustomerHistoryPanel } from "./customer-history";
import { customerPaymentTime, describeCustomerChange } from "../lib/customer-history-text";

import { CustomerPaymentStatusPanels } from "./customer-payment-status";
const labels = { new: "Новая", booked: "Записался", paid: "Оплатил", lost: "Не стал клиентом" } as const;
const dateText = (value: string) => new Date(value).toLocaleString("ru-RU", { timeZone: "Europe/Moscow", dateStyle: "short", timeStyle: "short" });
const paymentTime = () => new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 19);
export function CustomerLedgerPanel({ businessId, today }: { businessId: string; today: string }) {
  const [testMode, setTestMode] = useState(false), [locked, setLocked] = useState(false);
  return <section className="draft-section ledger-section" aria-label="Заявки и клиенты">
    <div className="draft-heading"><div><p className="eyebrow">Результаты бизнеса</p><h3>Заявки и клиенты</h3></div><label className="ledger-mode">Какие заявки показать<select value={String(testMode)} disabled={locked} onChange={event => setTestMode(event.target.value === "true")}><option value="false">Настоящие заявки</option><option value="true">Тестовые заявки</option></select></label></div>
    {testMode && <p className="ledger-warning">Тестовые данные. Они не входят в результат настоящей рекламы.</p>}
    <LedgerWorkspace key={`${businessId}:${testMode}`} businessId={businessId} testMode={testMode} today={today} locked={locked} onBusy={setLocked}/>
    <LeadInstallation key={`install:${businessId}:${testMode}`} businessId={businessId} testMode={testMode}/>
  </section>;
}
function LedgerWorkspace({ businessId, testMode, today, locked, onBusy }: { businessId: string; testMode: boolean; today: string; locked: boolean; onBusy: (busy: boolean) => void }) {
  const [startsOn, setStartsOn] = useState(() => new Date(Date.parse(today) - 6 * 86400000).toISOString().slice(0, 10)), [endsOn, setEndsOn] = useState(today);
  const key = `${businessId}:${testMode}:${startsOn}:${endsOn}`, [saved, setSaved] = useState<{ key: string; value: LedgerList } | null>(null), [error, setError] = useState(""), [working, setWorking] = useState(false), [selected, setSelected] = useState<CustomerLead | null>(null);
  const sequence = useRef(0), controller = useRef<AbortController | null>(null), days = (Date.parse(endsOn) - Date.parse(startsOn)) / 86400000;
  const valid = Number.isInteger(days) && days >= 0 && days < 90 && endsOn <= today;
  const value = saved?.key === key ? saved.value : null;
  const load = useCallback(async (cursor?: string | null) => {
    if (!valid) return;
    controller.current?.abort(); const request = new AbortController(); controller.current = request; const id = ++sequence.current; setWorking(true); setError("");
    try {
      const result = await ledgerFetch(`/api/analytics/leads?${ledgerScope(businessId, testMode, { startsOn, endsOn, ...(cursor ? { cursor } : {}) })}`, ledgerList, { signal: request.signal });
      if (result.businessId !== businessId || result.testMode !== testMode || result.summary.startsOn !== startsOn || result.summary.endsOn !== endsOn) throw Error("Wrong ledger");
      if (!request.signal.aborted && id === sequence.current) setSaved(previous => ({ key, value: cursor && previous?.key === key ? { ...result, leads: [...previous.value.leads, ...result.leads.filter(lead => !previous.value.leads.some(old => old.id === lead.id))] } : result }));
    } catch (failure) { if (!request.signal.aborted && id === sequence.current) setError(ledgerError(failure)); }
    finally { if (id === sequence.current) setWorking(false); }
  }, [businessId, testMode, startsOn, endsOn, valid, key]);
  useEffect(() => {
    let active = true; void Promise.resolve().then(() => { if (active) return load(); });
    return () => { active = false; controller.current?.abort(); };
  }, [load]);
  return <>
    <div className="setup-form statistics-dates"><div className="date-fields"><label>Итоги с<input type="date" value={startsOn} max={endsOn || today} disabled={locked} onChange={event => { setStartsOn(event.target.value); setSelected(null); }}/></label><label>Итоги по<input type="date" value={endsOn} min={startsOn} max={today} disabled={locked} onChange={event => { setEndsOn(event.target.value); setSelected(null); }}/></label></div></div>
    <p className="draft-note">Даты итогов и время заявок — по Москве. Считаем результаты обращений выбранного периода, даже если оплата была позже.</p>
    {!valid ? <p className="form-error" role="alert">Выберите период до 90 дней, без будущих дат.</p> : <>
      {value ? <>{working && <p role="status">Обновляем итоги и ленту заявок…</p>}<dl className="statistics-totals"><div><dt>Заявки за период</dt><dd>{value.summary.leads}</dd></div><div><dt>С оплатой</dt><dd>{value.summary.paidLeads}</dd></div><div><dt>Оплатившие люди</dt><dd>{value.summary.confirmedPeople}</dd></div></dl><p className="draft-note">Повторные посещения одного человека не увеличивают число людей. Цена привлечения пока неизвестна: связь с рекламой и первый визит бизнеса ещё не подтверждены.</p></> : !error && <p role="status">Получаем заявки…</p>}
      {error && <p className="form-error" role="alert">{error} {value ? "Показаны ранее полученные данные." : "Данные пока не получены."}</p>}
      <button className="text-button" disabled={working} onClick={() => void load()} type="button">{working ? "Обновляем заявки…" : "Обновить заявки"}</button>
      {value && <div className="ledger-list"><h4>Все обращения</h4><p className="draft-note">Лента за всё время; даты выше меняют только итоги.</p>{!value.leads.length ? <p>Заявок пока нет. Откройте «Код для сайта», чтобы подготовить подключение.</p> : value.leads.map(lead => <article className="ledger-row" key={lead.id}><div><time dateTime={lead.occurredAt}>{dateText(lead.occurredAt)}</time><strong className={`ledger-status ledger-${lead.status}`}>{labels[lead.status]}</strong></div><button className="text-button" type="button" disabled={locked} onClick={() => setSelected(lead)}>Открыть заявку {lead.externalId.slice(-8).toUpperCase()}</button></article>)}{value.nextCursor && <button className="text-button" disabled={working || locked} type="button" onClick={() => void load(value.nextCursor)}>Ещё заявки</button>}</div>}
    </>}
    {selected && <LeadDetails key={selected.id} businessId={businessId} testMode={testMode} selected={selected} onBusy={onBusy} onChanged={() => void load()}/>}
  </>;
}
function LeadDetails({ businessId, testMode, selected, onBusy, onChanged }: { businessId: string; testMode: boolean; selected: CustomerLead; onBusy: (busy: boolean) => void; onChanged: () => void }) {
  const [history, setHistory] = useState<LedgerHistory | null>(null), [people, setPeople] = useState<LedgerPeople | null>(null), [error, setError] = useState(""), [peopleError, setPeopleError] = useState(""), [working, setWorking] = useState(false), [sending, setSending] = useState(false), [uncertain, setUncertain] = useState(false);
  const [payment, setPayment] = useState(false), [choice, setChoice] = useState("reference"), [reference, setReference] = useState(""), [paidAt, setPaidAt] = useState(paymentTime), [checked, setChecked] = useState(false);
  const [personBusy, setPersonBusy] = useState(false);
  const personBusyChanged = useCallback((busy: boolean) => { setPersonBusy(busy); onBusy(busy); }, [onBusy]);
  const command = useRef<LedgerCommand | null>(null), alive = useRef(true), sequence = useRef(0), peopleSequence = useRef(0);
  const load = useCallback(async function loadHistoryPage(cursor?: string | null, expectedRevision?: number): Promise<void> {
    const id = ++sequence.current; setWorking(true);
    try {
      const result = await ledgerFetch(`/api/analytics/lead-history?${ledgerScope(businessId, testMode, { leadId: selected.id, ...(cursor ? { cursor } : {}) })}`, ledgerHistory);
      if (result.businessId !== businessId || result.testMode !== testMode || result.lead.id !== selected.id) throw Error("Wrong history");
      if (cursor && expectedRevision !== undefined && result.lead.revision !== expectedRevision) {
        if (alive.current && id === sequence.current) await loadHistoryPage();
        return;
      }
      if (alive.current && id === sequence.current) {
        setHistory(old => cursor && old?.lead.revision === result.lead.revision ? { ...result, changes: [...old.changes, ...result.changes.filter(change => !old.changes.some(previous => previous.id === change.id))], people: [...old.people, ...result.people.filter(person => !old.people.some(previous => previous.id === person.id))] } : result); setError("");
      }
    } catch (failure) { if (alive.current && id === sequence.current) setError(ledgerError(failure)); }
    finally { if (alive.current && id === sequence.current) setWorking(false); }
  }, [businessId, testMode, selected.id]);
  const loadPeople = useCallback(async (cursor?: string | null) => {
    const id = ++peopleSequence.current;
    try {
      const result = await ledgerFetch(`/api/analytics/customers?${ledgerScope(businessId, testMode, cursor ? { cursor } : {})}`, ledgerPeople);
      if (result.businessId !== businessId || result.testMode !== testMode) throw Error("Wrong customers");
      if (alive.current && id === peopleSequence.current) { setPeople(old => cursor && old ? { ...result, people: [...old.people, ...result.people.filter(person => !old.people.some(previous => previous.id === person.id))] } : result); setPeopleError(""); }
    } catch (failure) { if (alive.current && id === peopleSequence.current) setPeopleError(ledgerError(failure)); }
  }, [businessId, testMode]);
  useEffect(() => {
    const historyRequests = sequence, customerRequests = peopleSequence;
    alive.current = true; void Promise.resolve().then(() => { if (alive.current) { void load(); void loadPeople(); } });
    return () => { alive.current = false; historyRequests.current++; customerRequests.current++; onBusy(false); };
  }, [load, loadPeople, onBusy]);
  async function send(next?: LedgerCommand) {
    if (sending) return;
    if (next) command.current = next;
    if (!command.current) return;
    setSending(true); onBusy(true); setError("");
    try {
      const result = await ledgerFetch("/api/analytics/leads", z.object({ lead: customerLeadView }).strict(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ businessId, testMode, command: command.current }) });
      if (result.lead.id !== selected.id || result.lead.testMode !== testMode) throw Error("Wrong result");
      command.current = null;
      if (alive.current) { setUncertain(false); setPayment(false); setChecked(false); onBusy(false); onChanged(); await load(); if (alive.current) await loadPeople(); }
    } catch (failure) {
      if (alive.current) {
        if (failure instanceof LedgerRequestError && failure.status < 500) { command.current = null; onBusy(false); }
        setUncertain(Boolean(command.current)); setError(ledgerError(failure));
      }
    } finally { if (alive.current) setSending(false); }
  }
  const lead = history?.lead, disabled = !lead || working || sending || uncertain || personBusy;
  const availablePeople = [...(people?.people ?? []), ...(history?.people ?? []).filter(person => !people?.people.some(previous => previous.id === person.id))];
  const currentPerson = history?.people.find(person => person.id === lead?.customerId);
  const projectionPersonId = lead?.customerId ?? history?.changes.find(change => change.before.customerId)?.before.customerId;
  const projectionPerson = history?.people.find(person => person.id === projectionPersonId);
  return <section className="ledger-detail" aria-label="Выбранная заявка">
    <h4>Заявка {selected.externalId.slice(-8).toUpperCase()} от {dateText(selected.occurredAt)} {testMode ? "· тестовая" : ""}</h4>
    <p>Сайт сообщил о заявке. Связь с рекламой ещё не подтверждена. Контакты и содержание формы остаются на вашем сайте.</p>
    {lead && <p>Результат: <strong>{labels[lead.status]}</strong>{lead.paidAt && ` · Оплата ${customerPaymentTime(lead.paidAt)}`}</p>}
    {currentPerson && <p className="ledger-current-person">Номер клиента: <strong>{currentPerson.reference}</strong></p>}
    {lead?.status === "paid" && lead.customerId && <CustomerHistoryPanel key={`${lead.customerId}:${lead.revision}`} businessId={businessId} personId={lead.customerId} testMode={testMode} blocked={working || sending || uncertain} onBusy={personBusyChanged}/>}
    {lead && projectionPersonId && <CustomerPaymentStatusPanels key={`projection:${projectionPersonId}:${lead.revision}:${working || sending || uncertain || personBusy}`} businessId={businessId} personId={projectionPersonId} customerReference={projectionPerson?.reference} testMode={testMode} blocked={working || sending || uncertain || personBusy}/>}
    <details><summary>Номер заявки на вашем сайте</summary><code className="ledger-receipt">{selected.externalId}</code></details>
    {working && <p role="status">Получаем актуальное состояние…</p>}
    {error && <p role="alert" className="form-error">{error}</p>}
    {uncertain && <p className="ledger-warning">Сохранение не подтверждено. Повтор использует то же действие и не создаёт вторую запись.</p>}
    <div className="preparation-actions"><button className="text-button" type="button" disabled={working || sending || personBusy} onClick={() => void load()}>Обновить историю заявки</button>{uncertain && <button className="primary-button" disabled={sending} type="button" onClick={() => void send()}>Повторить сохранение результата</button>}</div>
    {lead && <>
      {lead.status === "paid" && <p className="ledger-warning">Изменение результата снимет подтверждение оплаты в этом учёте. Уже отправленное событие Метрики это не удалит.</p>}
      <div className="preparation-actions">{(["new", "booked", "lost"] as const).filter(status => status !== lead.status).map(status => <button className="text-button" disabled={disabled} key={status} type="button" onClick={() => void send({ action: "set_status", operationId: crypto.randomUUID(), leadId: lead.id, expectedRevision: lead.revision, status })}>{lead.status === "paid" ? "Снять оплату: " : ""}{status === "new" ? "Вернуть в новые" : status === "booked" ? "Отметить запись" : "Отметить отказ"}</button>)}<button className="primary-button" type="button" disabled={disabled} onClick={() => { setPayment(true); setChecked(false); setChoice(lead.customerId ?? "reference"); setPaidAt(lead.paidAt ? new Date(Date.parse(lead.paidAt) + 10800000).toISOString().slice(0, 19) : paymentTime()); }}>{lead.status === "paid" ? "Уточнить оплату" : "Подтвердить оплату"}</button></div>
      {payment && <form className="setup-form ledger-payment" onSubmit={event => { event.preventDefault(); if (!checked || disabled) return; const date = new Date(paidAt + "+03:00"); if (!Number.isFinite(date.getTime())) { setError("Укажите время оплаты."); return; } void send({ action: "confirm_paid", operationId: crypto.randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt: lead.paidAt && new Date(Date.parse(lead.paidAt) + 10800000).toISOString().slice(0, 19) === paidAt ? lead.paidAt : date.toISOString(), customer: choice === "reference" ? { reference } : { id: choice } }); }}>
        <h5>Подтверждение оплаты {testMode ? "· тест" : ""}</h5><fieldset disabled={disabled}><label>Кто оплатил<select value={choice} onChange={event => setChoice(event.target.value)}><option value="reference">Указать постоянный номер</option>{availablePeople.map(person => <option value={person.id} key={person.id}>{person.reference}</option>)}</select></label>
        {choice === "reference" && <label>Номер клиента из вашей записи<input value={reference} onChange={event => setReference(event.target.value)} required maxLength={128} placeholder="Например, клиент-17" autoComplete="off"/></label>}
        <p>Используйте тот же номер для повторных посещений. Телефон не обязателен. Первая оплата в сервисе ещё не доказывает, что человек впервые пришёл в ваш бизнес.</p>
        {peopleError && <p className="form-error" role="alert">Не удалось получить сохранённые номера: {peopleError}</p>}{people?.nextCursor && <button type="button" className="text-button" onClick={() => void loadPeople(people.nextCursor)}>Ещё сохранённые номера</button>}
        <label>Время оплаты (Москва)<input type="datetime-local" step="1" value={paidAt} onChange={event => setPaidAt(event.target.value)} required/></label><label className="ledger-check"><input type="checkbox" required checked={checked} onChange={event => setChecked(event.target.checked)}/>Я проверил оплату {testMode ? "в тестовом примере" : "по своей записи"}</label><button className="primary-button" disabled={!checked} type="submit">Сохранить оплату</button></fieldset>
      </form>}
      <h5>История результата</h5>{history.changes.length ? <ol className="ledger-history">{history.changes.map(change => <li key={change.id}><time dateTime={change.createdAt}>{dateText(change.createdAt)}</time><p>{describeCustomerChange(change, history.people)}</p></li>)}</ol> : <p>Результат ещё не меняли.</p>}
      {history.nextCursor && <button className="text-button" type="button" disabled={working || personBusy} onClick={() => void load(history.nextCursor, lead.revision)}>Ещё изменения</button>}
      {lead.latestChangeId && <><button className="text-button" type="button" disabled={disabled} onClick={() => void send({ action: "undo", operationId: crypto.randomUUID(), leadId: lead.id, expectedRevision: lead.revision, changeId: lead.latestChangeId! })}>Отменить последнее изменение</button><p className="draft-note">Возврат сохраняет историю. Событие Метрики не удаляется. Цена привлечения остаётся неизвестной.</p></>}
    </>}
  </section>;
}
