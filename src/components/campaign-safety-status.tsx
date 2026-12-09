import Link from "next/link";
import type { SafetyStatus } from "../server/campaigns/safety-stops";
import { safetyExplanation } from "../server/campaigns/safety-stops";

export function CampaignSafetyStatus({ rows }: { rows: SafetyStatus[] }) {
  if (!rows.length) return null;
  return <section className="campaign-safety" aria-label="Защита рекламы">
    <span className="eyebrow">Защита вашего бюджета</span><h2>Проверяем безопасность показов</h2>
    {rows.slice(0, 5).map(row => <article key={row.id}>
      <h3>{row.channel === "search" ? "Реклама в поиске" : "Реклама на сайтах"} · №{row.campaign_id}</h3><p>{safetyExplanation[row.reason]}</p>
      {row.resumed_at ? <p>После защитной остановки Директ подтвердил новый запуск.</p>
        : !row.access_available ? <p role="alert">Подключите Директ заново. Без доступа мы не можем подтвердить остановку. <Link href="/dashboard/connections">Перейти к подключению</Link></p>
          : row.job_state !== "succeeded" || !row.confirmed_at ? <p role="status">Проверяем состояние кампании. Остановка пока не подтверждена.</p>
            : <p>Последняя проверка Директа подтвердила отсутствие показов: <time dateTime={row.confirmed_at.toISOString()}>{row.confirmed_at.toLocaleString("ru-RU", { timeZone: "Asia/Yekaterinburg" })}</time>.</p>}
      <p>Денежный резерв сохранён. Чтобы вернуть показы, устраните причину и запустите кампанию в управлении рекламой — бюджет проверим заново.</p>
    </article>)}
  </section>;
}
