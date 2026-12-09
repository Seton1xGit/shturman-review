"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { campaignControlDataSchema, campaignControlViewSchema, campaignControlNames, campaignControlStates,
  type CampaignControlData } from "../lib/campaign-control";

type Command = { action: "launch" | "stop"; executionId: string; campaignId: number; operationId: string }
  | { action: "restore"; id: string; operationId: string } | { action: "cancel"; id: string };
const date = (value: string) => new Date(`${value}T00:00:00Z`).toLocaleDateString("ru-RU", { timeZone: "UTC" });

export function CampaignControlPanel({ businessId }: { businessId: string }) {
  return <CampaignControlContent key={businessId} businessId={businessId}/>;
}

function CampaignControlContent({ businessId }: { businessId: string }) {
  const [data, setData] = useState<CampaignControlData | null>(null), [failure, setFailure] = useState<string | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const generation = useRef(0), locked = useRef(false), pending = useRef(new Map<string, Command>());
  const controllers = useRef(new Set<AbortController>()), readNumber = useRef(0), writeNumber = useRef(0);
  const request = useCallback(async (body?: Command) => {
    const epoch = generation.current, controller = new AbortController(); controllers.current.add(controller);
    if (body) writeNumber.current += 1;
    const write = writeNumber.current, read = body ? null : ++readNumber.current;
    try {
      const response = await fetch(`/api/campaigns/control${body ? "" : `?${new URLSearchParams({ businessId })}`}`, {
        method: body ? "POST" : "GET", cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45000)]),
        ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
      });
      const raw = await response.json();
      if (!response.ok) throw new Error(typeof raw?.message === "string" ? raw.message : "Не удалось получить состояние рекламы.");
      if (epoch !== generation.current || controller.signal.aborted) return null;
      if (body) {
        const parsed = campaignControlViewSchema.parse(raw.operation);
        if (parsed.businessId !== businessId || (body.action === "cancel" && parsed.id !== body.id)) throw new Error("Пришёл ответ другого изменения.");
        return parsed;
      }
      if (read !== readNumber.current || write !== writeNumber.current) return null;
      const parsed = campaignControlDataSchema.parse(raw);
      if (parsed.businessId !== businessId || [...parsed.operations, ...parsed.targets].some(item => item.businessId !== businessId)) throw new Error("Пришли сведения другого бизнеса.");
      setData(parsed); setFailure(null); return parsed;
    } finally { controllers.current.delete(controller); }
  }, [businessId]);

  useEffect(() => {
    generation.current += 1;
    const epoch = generation.current, active = controllers.current;
    locked.current = false; pending.current.clear();
    const refresh = () => { if (!locked.current) void request().catch(() => {
      if (generation.current === epoch) setFailure("Не удалось обновить состояние. Уже сохранённые действия продолжают проверяться на сервере.");
    }); };
    refresh();
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, 10000);
    return () => { generation.current += 1; clearInterval(timer); for (const controller of active) controller.abort(); active.clear(); };
  }, [request]);

  const send = async (key: string, commands: () => { key: string; body: Command }[]) => {
    if (locked.current) return;
    const epoch = generation.current; locked.current = true; setWorking(key); setFailure(null);
    try {
      const batch = commands();
      for (const command of batch) {
        let body = pending.current.get(command.key);
        if (!body) { body = command.body; pending.current.set(command.key, body); }
        if (!await request(body) || epoch !== generation.current) return;
      }
      if (await request()) for (const command of batch) pending.current.delete(command.key);
    } catch (error) {
      if (epoch === generation.current) setFailure(`${error instanceof Error ? error.message : "Ответ не получен."} Сохранённый запрос можно повторить с тем же номером.`);
    } finally { if (epoch === generation.current) { locked.current = false; setWorking(null); } }
  };

  const groups = new Map<string, CampaignControlData["targets"]>();
  for (const target of data?.targets ?? []) groups.set(target.executionId, [...(groups.get(target.executionId) ?? []), target]);
  return <section className="draft-section" aria-label="Запуск рекламы и изменения">
    <div className="draft-heading"><div><p className="eyebrow">Реклама в Яндексе</p><h3>Запуск и изменения</h3></div></div>
    <p>Перед запуском проверим объявления и общий бюджет. Одобрение Яндекса может занять время; проверка продолжится, если закрыть эту страницу.</p>
    {failure && <p className="form-error" role="alert">{failure}</p>}
    {!data && <p role="status">Получаем сохранённое состояние…</p>}
    {data && !groups.size && <p>Сначала подготовьте объявления выше. Здесь появится следующий шаг.</p>}
    {[...groups.entries()].map(([id, targets]) => {
      const allowed = targets.every(item => item.canRequestLaunch), waiting = targets.some(item => item.waiting);
      const confirmed = targets.every(item => item.launchConfirmed);
      return <article className="preparation-summary" key={id}>
        <h4>{date(targets[0]!.startsOn)} — {date(targets[0]!.endsOn)}</h4>
        <p>{targets.map(item => item.channel === "search" ? "Поиск Яндекса" : "Сайты и приложения").join(" · ")}</p>
        <p>{waiting ? "Запрос сохранён. Проверяем объявления и результат в Яндексе."
          : confirmed ? "Запуск подтверждён. Последующие расходы смотрите в статистике."
            : allowed ? "Объявления подготовлены. Можно передать их на проверку и запуск."
              : "Запуск пока недоступен: условия оплаты и разрешение расходов ещё проверяются."}</p>
        {!confirmed && <button className="primary-button" type="button" disabled={!!working || !allowed}
          onClick={() => { void send(`launch:${id}`, () => targets.map(target => ({ key: `launch:${target.executionId}:${target.campaignId}`,
            body: { action: "launch", executionId: target.executionId, campaignId: target.campaignId, operationId: crypto.randomUUID() } }))); }}>
          {working === `launch:${id}` ? "Сохраняем запрос…" : "Проверить и запустить рекламу"}</button>}
        {targets.some(target => target.canRequestStop) && <button className="text-button" type="button" disabled={!!working || waiting}
          onClick={() => { void send(`stop:${id}`, () => targets.filter(target => target.canRequestStop).map(target => ({
            key: `stop:${target.executionId}:${target.campaignId}`,
            body: { action: "stop", executionId: target.executionId, campaignId: target.campaignId, operationId: crypto.randomUUID() },
          }))); }}>{working === `stop:${id}` ? "Сохраняем остановку…" : "Остановить рекламу"}</button>}
      </article>;
    })}
    {!!data?.operations.length && <div aria-live="polite"><h4>Что менялось и почему</h4>{data.operations.map(operation => <article className="preparation-summary" key={operation.id}>
      <strong>{campaignControlNames[operation.kind]}</strong><p>{campaignControlStates[operation.state]}</p>
      <p>{operation.explanation}</p>{operation.message && <p>{operation.message}</p>}
      <p className="draft-note">Состояние сохранено {new Date(operation.updatedAt).toLocaleString("ru-RU")}</p>
      <div className="preparation-actions">
        {operation.canCancel && <button className="text-button" type="button" disabled={!!working} onClick={() => { void send(`cancel:${operation.id}`, () => [{ key: `cancel:${operation.id}`, body: { action: "cancel", id: operation.id } }]); }}>Отменить до отправки</button>}
        {operation.canRestore && <button className="text-button" type="button" disabled={!!working}
          onClick={() => { void send(`restore:${operation.id}`, () => [{ key: `restore:${operation.id}`, body: { action: "restore", id: operation.id, operationId: crypto.randomUUID() } }]); }}>{operation.kind === "stop" ? "Вернуть рекламу в работу" : "Вернуть прежний лимит"}</button>}
      </div>
    </article>)}</div>}
    <p className="draft-note">Возврат лимита — новое изменение после проверки оставшегося бюджета. Уже потраченные деньги он не возвращает.</p>
  </section>;
}
