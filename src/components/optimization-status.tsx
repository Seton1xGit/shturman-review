import type { OptimizationDecisions } from "../server/optimization/store";

type Decision = Awaited<ReturnType<OptimizationDecisions["latest"]>>[number];
const labels: Record<Decision["state"], string> = {
  observed: "Наблюдаем", pending: "Изменение подготовлено", applied: "Изменение подтверждено Яндексом",
  failed: "Изменение не отправлено", stale: "Исходные данные изменились", attention: "Проверяем результат изменения",
};

export function OptimizationStatus({ decisions }: { decisions: Decision[] }) {
  return <section className="integration-panel" aria-label="Автоматическое управление рекламой">
    <span className="eyebrow">Решения по результатам</span>
    <h3>Как Штурман оценивает рекламу</h3>
    <p>Сравниваем ваш ориентир с ценой нового клиента, который впервые оплатил в течение семи календарных дней после визита из рекламы.</p>
    <p>Первые два дня наблюдаем. Затем ждём закрытия семидневного окна и подтверждения оплат. Для оценки цены нужно не меньше десяти новых клиентов. Короткого рекламного периода может не хватить.</p>
    <p>Общий бюджет остаётся прежним. Лимит эффективной кампании можно увеличить только из его свободной части; дорогую рекламу — остановить. Подготовленное изменение ещё не означает, что Яндекс его выполнил.</p>
    {!decisions.length ? <p>Сохранённых решений пока нет. Они появятся после запуска кампании и проверки её данных.</p>
      : decisions.map(item => <article key={item.id} className="budget-summary">
        <h4>Кампания {item.campaignId} · {labels[item.state]}</h4>
        <p>{item.explanation}</p>{item.message && <p>{item.message}</p>}
        <small>Проверено: <time dateTime={item.checkedAt}>{new Date(item.checkedAt).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" })}</time> · время Москвы</small>
      </article>)}
    <p>Результаты действий и возврат доступных настроек находятся в разделе управления кампанией. Потраченные деньги при возврате не восстанавливаются.</p>
  </section>;
}
