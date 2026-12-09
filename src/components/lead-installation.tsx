"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { collectionSourceView } from "../lib/lead-collection";
import { ledgerError, ledgerFetch, ledgerScope, LedgerRequestError } from "../lib/ledger-client";

const installationResponse = z.object({ source: collectionSourceView.nullable(), installation: z.object({
  businessId: z.uuid(), sourceId: z.uuid(), origin: z.url(), testMode: z.boolean(), endpoint: z.url(), publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/), counterId: z.string(), eventName: z.string(), code: z.string().min(20).max(100000),
}).strict().nullable() }).strict();
type State = z.infer<typeof installationResponse>;
type Command = { action: "enable"; businessId: string; operationId: string; testMode: boolean } | { action: "disable"; businessId: string; operationId: string; sourceId: string };
export function LeadInstallation({ businessId, testMode }: { businessId: string; testMode: boolean }) {
  const [data, setData] = useState<State | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false), [copied, setCopied] = useState(false);
  const command = useRef<Command | null>(null), [uncertain, setUncertain] = useState(false), sequence = useRef(0);
  const scope = `${businessId}:${testMode}`;
  const load = useCallback(async (signal?: AbortSignal) => {
    const value = await ledgerFetch(`/api/analytics/lead-collection?${ledgerScope(businessId, testMode)}`, installationResponse, { signal });
    if (value.source && (value.source.businessId !== businessId || value.source.testMode !== testMode)) throw Error("Wrong installation");
    if (value.installation && (!value.source || value.source.state !== "active" || value.installation.businessId !== businessId || value.installation.testMode !== testMode || value.installation.sourceId !== value.source.id || value.installation.origin !== value.source.origin)) throw Error("Wrong installation");
    return value;
  }, [businessId, testMode]);
  useEffect(() => {
    const controller = new AbortController(), requests = sequence, id = ++sequence.current;
    void load(controller.signal).then(value => { if (!controller.signal.aborted && id === sequence.current) { setData(value); setError(""); } }).catch(failure => { if (!controller.signal.aborted && id === sequence.current) setError(ledgerError(failure)); });
    return () => { controller.abort(); requests.current++; };
  }, [load, scope]);
  async function send(next?: Command) {
    if (busy) return;
    if (next) command.current = next;
    if (!command.current) return;
    const id = ++sequence.current; setBusy(true); setError(""); setCopied(false);
    try {
      await ledgerFetch("/api/analytics/lead-collection", z.object({ source: collectionSourceView }).strict(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command.current) });
      command.current = null; setData(null);
      const current = await load(); if (id === sequence.current) { setData(current); setUncertain(false); }
    } catch (failure) {
      if (id === sequence.current) {
        if (failure instanceof LedgerRequestError && failure.status < 500) command.current = null;
        setUncertain(Boolean(command.current)); setError(ledgerError(failure));
      }
    } finally { if (id === sequence.current) setBusy(false); }
  }
  return <details className="lead-installation" aria-label="Код для сайта">
    <summary>Код для сайта · {testMode ? "тестовые заявки" : "настоящие заявки"}</summary>
    <p>Код передаёт принятую вашим сайтом форму в «Штурман». Переход на страницу и нажатие кнопки не считаются заявкой.</p>
    {data && <p className="draft-note">{!data.source ? "Код ещё не подготовлен." : data.source.state === "active" ? `Код подготовлен для ${data.source.origin}. Установка на сайте ещё требует проверки.` : data.source.state === "disabled" ? "Этот код отключён. Сохранённые заявки остались." : "Сайт или подключение аналитики изменились. Подготовьте новый код."}</p>}
    {testMode && <p className="ledger-warning">Тестовый код не отправляет настоящую цель обращения в Метрику.</p>}
    <div className="preparation-actions">
      <button className="primary-button" disabled={busy || uncertain || !data} type="button" onClick={() => void send({ action: "enable", businessId, operationId: crypto.randomUUID(), testMode })}>{data?.source?.state === "active" ? "Заменить код — прежний отключится" : "Подготовить код"}</button>
      {data?.source?.state === "active" && <button className="text-button" disabled={busy || uncertain} type="button" onClick={() => void send({ action: "disable", businessId, sourceId: data.source!.id, operationId: crypto.randomUUID() })}>Отключить этот код</button>}
      <button className="text-button" disabled={busy} type="button" onClick={() => { const id = ++sequence.current; setBusy(true); void load().then(value => { if (id === sequence.current) { setData(value); setError(""); } }).catch(failure => { if (id === sequence.current) { setData(null); setError(ledgerError(failure)); } }).finally(() => { if (id === sequence.current) setBusy(false); }); }}>Обновить состояние кода</button>
      {uncertain && <button className="primary-button" disabled={busy} type="button" onClick={() => void send()}>Повторить сохранение кода</button>}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    {busy && <p role="status">Сохраняем настройку…</p>}
    {data?.installation && !busy && !uncertain && <>
      <label className="ledger-code-label">Код для разработчика вашего сайта<textarea className="installation-code" readOnly value={data.installation.code} spellCheck={false}/></label>
      <button className="text-button" type="button" onClick={() => { void navigator.clipboard.writeText(data.installation!.code).then(() => setCopied(true)).catch(() => setError("Не удалось скопировать. Выделите текст кода и скопируйте вручную.")); }}>Скопировать код заявок</button>
      {copied && <span role="status">Код скопирован</span>}
      <ol className="ledger-instructions"><li>Установите официальный код выбранного счётчика Метрики.</li><li>Разместите этот код на указанном сайте.</li><li>После успешного ответа формы вызовите accepted с постоянным номером и временем заявки. Разработчик сайта должен сохранять их при повторе.</li></ol>
      <pre className="ledger-example">{`window.shturmanLead.accepted({\n  externalId: receipt.uuid,\n  occurredAt: receipt.acceptedAt\n});`}</pre>
      <p className="draft-note">Заявка в сервисе и отправка события в Метрику подтверждаются отдельно. Очистка данных браузера может потерять местную очередь. Копирование кода не означает, что он уже установлен.</p>
    </>}
  </details>;
}
