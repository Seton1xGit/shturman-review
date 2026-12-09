"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { campaignStatisticsSummary, parseCampaignStatistics, type CampaignStatistics } from "../lib/campaign-statistics";

const reasonText: Record<CampaignStatistics["reasons"][number], string> = {
  direct_disconnected: "Подключите рекламный кабинет ниже.",
  direct_expired: "Разрешение кабинета истекло. Подключите его заново.",
  invalid_connection: "Не удалось проверить подключение кабинета. Подключите его заново.",
  unsupported_currency: "Пока поддерживаются кабинеты с расчётами в рублях.",
  unresolved_campaigns: "Создание кампаний ещё не подтверждено. Полный расход пока неизвестен.",
  different_account: "Часть кампаний относится к другому кабинету. Общий расход пока неизвестен.",
  inventory_limit: "Кампаний слишком много для полной проверки. Общий расход пока неизвестен.",
  provider_error: "Не удалось получить отчёт из Директа. Попробуйте обновить его ещё раз.",
  report_expired: "Время ожидания отчёта истекло. Запросите новый отчёт.",
};

export function CampaignStatisticsPanel({ businessId, today }: { businessId: string; today: string }) {
  const [startsOn, setStartsOn] = useState(() => new Date(Date.parse(today) - 6 * 86400000).toISOString().slice(0, 10));
  const [endsOn, setEndsOn] = useState(today);
  const key = `${businessId}:${startsOn}:${endsOn}`;
  const [stored, setStored] = useState<{ key: string; value: CampaignStatistics } | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const [workingKey, setWorkingKey] = useState<string | null>(null);
  const inFlight = useRef<{ controller: AbortController; method: string } | null>(null);
  const days = (Date.parse(endsOn) - Date.parse(startsOn)) / 86400000;
  const valid = Number.isInteger(days) && days >= 0 && days < 90 && endsOn <= today;
  const value = stored?.key === key ? stored.value : null;
  const summary = value ? campaignStatisticsSummary(value) : null;

  const load = useCallback(async (method: "GET" | "POST") => {
    if (!valid || (method === "GET" && inFlight.current)) return;
    inFlight.current?.controller.abort();
    const controller = new AbortController();
    inFlight.current = { controller, method };
    try {
      const period = { businessId, startsOn, endsOn };
      const response = await fetch(`/api/statistics/direct${method === "GET" ? `?${new URLSearchParams(period)}` : ""}`, {
        method, cache: "no-store", signal: controller.signal,
        ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(period) } : {}),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message ?? "Не удалось получить расходы. Попробуйте позже.");
      const statistics = parseCampaignStatistics(data, period);
      return controller.signal.aborted ? null : statistics;
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      return null;
    } finally {
      if (inFlight.current?.controller === controller) inFlight.current = null;
    }
  }, [businessId, startsOn, endsOn, valid]);

  useEffect(() => {
    let live = true;
    const receive = () => { void load("GET").then(statistics => {
      if (live && statistics) { setStored({ key, value: statistics }); setFailure(null); }
    }).catch(error => { if (live) setFailure({ key, message: error instanceof Error ? error.message : "Не удалось получить расходы." }); }); };
    receive();
    const timer = setInterval(() => { if (!document.hidden) receive(); }, 5000);
    return () => { live = false; clearInterval(timer); inFlight.current?.controller.abort(); inFlight.current = null; };
  }, [load, key]);

  const heading = !value ? "Получаем сведения" : ({ idle: "Отчёт ещё не запрошен", no_campaigns: "Подтверждённых кампаний пока нет", blocked: "Для отчёта нужна проверка", pending: "Директ готовит отчёт", ready: "Расходы получены", failed: "Отчёт не получен" } as const)[value.state];
  const previous = summary?.previousSnapshot || Boolean(failure?.key === key && value?.snapshot);
  return <section className="draft-section statistics-section" aria-label="Расходы на рекламу">
    <div className="draft-heading"><div><p className="eyebrow">Результаты рекламы</p><h3>Расходы и переходы</h3></div><span className="draft-status">Яндекс Директ</span></div>
    <p className="draft-note">Только кампании этого бизнеса, созданные через «Штурман». Даты и время — по Москве.</p>
    <div className="setup-form statistics-dates"><div className="date-fields">
      <label>Начало периода<input type="date" value={startsOn} max={endsOn || today} onChange={event => setStartsOn(event.target.value)}/></label>
      <label>Конец периода<input type="date" value={endsOn} min={startsOn} max={today} onChange={event => setEndsOn(event.target.value)}/></label>
    </div></div>
    {!valid ? <p className="form-error" role="alert">Выберите период до 90 дней, без будущих дат.</p> : <>
      <div aria-live="polite"><strong>{heading}</strong>
        {value?.reasons.map(reason => <p className="draft-note" key={reason}>{reasonText[reason]}</p>)}
        {value?.state === "no_campaigns" && <p className="draft-note">Расход пока неизвестен. Отсутствие отчёта не означает нулевой расход.</p>}
        {value?.state === "pending" && <p className="draft-note">Можно закрыть страницу: получение продолжится на сервере.</p>}
        {previous && <p className="statistics-previous">Показан предыдущий результат. Новый отчёт пока не получен.</p>}
      </div>
      {summary?.expenses !== null && summary?.expenses !== undefined && <>
        <dl className="statistics-totals"><div><dt>Расходы</dt><dd>{summary.expenses}</dd></div><div><dt>Показы</dt><dd>{summary.impressions}</dd></div><div><dt>Переходы</dt><dd>{summary.clicks}</dd></div></dl>
        <p className="draft-note">Получено {new Date(summary.receivedAt!).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" })}. Сумма с НДС и учётом скидки подписки. Директ может уточнить данные.</p>
      </>}
      {failure?.key === key && <p className="form-error" role="alert">{failure.message}</p>}
      <button className="primary-button" type="button" disabled={workingKey === key || value?.state === "pending" || value?.state === "blocked" || value?.state === "no_campaigns"} onClick={() => {
        setWorkingKey(key);
        void load("POST").then(statistics => { if (statistics) { setStored({ key, value: statistics }); setFailure(null); } })
          .catch(error => setFailure({ key, message: error instanceof Error ? error.message : "Не удалось запросить отчёт." }))
          .finally(() => setWorkingKey(current => current === key ? null : current));
      }}>{workingKey === key ? "Запрашиваем отчёт…" : value?.state === "pending" ? "Отчёт готовится…" : "Обновить расходы"}</button>
    </>}
    <p className="draft-note">Заявки и оплаты показаны в разделе «Заявки и клиенты» ниже. Число переходов не определяет число клиентов.</p>
  </section>;
}
