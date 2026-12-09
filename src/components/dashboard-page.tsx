import Link from "next/link";
import { CampaignSafetyStatus } from "@/components/campaign-safety-status";
import { BusinessEditor } from "@/components/business-editor";
import { CampaignSafetyStops } from "@/server/campaigns/safety-stops";
import { CampaignControlPanel } from "@/components/campaign-control";
import { OptimizationStatus } from "@/components/optimization-status";
import { OptimizationDecisions } from "@/server/optimization/store";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAuth } from "@/server/auth";
import { loginConfigured } from "@/server/config";
import { WorkspaceShell } from "@/components/workspace-shell";
import "../app/dashboard/dashboard.css";
import type { WorkspaceSection } from "./workspace-navigation";
import { getPool } from "@/server/db";
import { ownerOverview } from "@/server/businesses/store";
import { BusinessForm, BudgetForm } from "@/components/business-forms";
import { formatRubles } from "@/lib/format-money";
import { SignOutButton } from "@/components/sign-out-button";
import { DirectConnection } from "@/components/direct-connection";
import { DirectBrowserLauncher } from "@/components/direct-browser-launcher";
import { directConnectionMode } from "@/server/connections/mode";
import { CampaignDraftForm } from "@/components/campaign-draft";
import { CampaignPreparationPanel } from "@/components/campaign-preparation";
import { listDrafts } from "@/server/campaigns/drafts";
import { DirectConnections, directConfiguration } from "@/server/connections/direct";
import { MetrikaConnections, metrikaConfiguration } from "@/server/connections/metrika";
import { MetrikaConnection } from "@/components/metrika-connection";

import { readRegions } from "@/server/campaigns/regions";
import { CampaignRegionsForm } from "@/components/campaign-regions";
import { CampaignStatisticsPanel } from "@/components/campaign-statistics";
import { CustomerLedgerPanel } from "@/components/customer-ledger";

import { BusinessAcquisitionSettings } from "@/server/businesses/acquisition-settings";
import { AcquisitionSettingsForm } from "@/components/acquisition-settings";
export async function DashboardPage({ section }: { section: WorkspaceSection }) {
  if (!loginConfigured()) redirect("/");
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (!session) redirect("/");
  const [overview, connection, drafts] = await Promise.all([
    ownerOverview(getPool(), session.user.id),
    new DirectConnections(getPool(), directConfiguration()).state(session.user.id),
    section === "business-setup" ? listDrafts(getPool(), session.user.id) : [],
  ]);
  const safety = new CampaignSafetyStops(getPool());
  const safetyStates = new Map(await Promise.all((section === "campaign-management" ? overview.businesses : []).map(async business => [business.id, await safety.history(session.user.id, business.id)] as const)));
  const optimization = new OptimizationDecisions(getPool(), directConfiguration());
  const decisions = new Map(await Promise.all((section === "campaign-management" ? overview.businesses : []).map(async business => [business.id, await optimization.latest(session.user.id, business.id)] as const)));
  const criteria = new BusinessAcquisitionSettings(getPool());
  const acquisitionSettings = new Map(await Promise.all((section === "campaign-management" ? overview.businesses : []).map(async business => [business.id, await criteria.read(session.user.id, business.id)] as const)));
  const analytics = new MetrikaConnections(getPool(), metrikaConfiguration());
  const analyticsStates = new Map(await Promise.all((section === "direct-connection" ? overview.businesses : []).map(async business => [business.id, await analytics.state(session.user.id,business.id)] as const)));
  const regionStates = new Map(await Promise.all((section === "business-setup" ? overview.businesses : []).map(async business => [business.id, await readRegions(getPool(), session.user.id, business.id)] as const)));
  return <WorkspaceShell activeSection={section} name={session.user.name} businessCount={overview.businesses.length} budgetCount={overview.budgets.length}
    directConnected={connection.connection?.status === "connected" && !connection.connection.expired} accountAction={<SignOutButton/>}>
    {section === "business-setup" && (
    <section className="workspace-section" id="business-setup" aria-labelledby="setup-title">
      <div className="workspace-section-heading"><div><p className="workspace-kicker">Начнём с основы</p><h1 id="setup-title">Подготовка</h1></div><p>Описание и бюджет можно сохранить заранее. Это не запускает показы.</p></div>
      {!overview.businesses.length ? <div className="workspace-onboarding"><div className="workspace-panel"><BusinessForm/></div><aside className="workspace-guide"><span className="workspace-guide-icon" aria-hidden="true">↗</span><h2>Вы знаете своё дело.<br/>Мы поможем с рекламой.</h2><p>Не нужно разбираться в ставках и рекламных настройках. Начните с того, что уже знаете.</p><ol><li><span>01</span><div><strong>Услуги и город</strong><p>Что предлагаете и где ждёте клиентов.</p></div></li><li><span>02</span><div><strong>Сайт и предложение</strong><p>Куда привести человека и чем его заинтересовать.</p></div></li><li><span>03</span><div><strong>Кабинет и бюджет</strong><p>Подключим Яндекс и проверим условия перед показами.</p></div></li></ol><small>Деньги остаются в вашем рекламном кабинете.</small></aside></div> : overview.businesses.map(business => {
        const plans = overview.budgets.filter(plan => plan.business_id === business.id);
        return <div className="workspace-business" key={business.id}>
          <div className="business-summary"><span className="workspace-business-mark" aria-hidden="true">↗</span><div><span className="eyebrow">Ваш бизнес</span><h2>{business.name}</h2><p>{business.city} · {business.services}</p><p>{business.offer}</p></div></div>
          <BusinessEditor businessId={business.id}/>
          <div className="workspace-panels">
            <div className="workspace-panel"><CampaignRegionsForm key={`${business.id}:${regionStates.get(business.id)!.connectionVersion}`} initial={regionStates.get(business.id)!} city={business.city} businessName={business.name}/></div>
            {!plans.length ? <div className="workspace-panel"><BudgetForm businessId={business.id}/></div> : plans.map(plan => <div className="workspace-plan" key={plan.id}>
              <div className="budget-summary"><div><span className="eyebrow">Бюджет сохранён</span><h3>{formatRubles(plan.limit_kopecks)}</h3></div><div><p><time dateTime={plan.starts_on}>{plan.starts_on}</time> — <time dateTime={plan.ends_on}>{plan.ends_on}</time></p><p>План периода сохранён. Расходы и изменения доступны в разделах «Результаты» и «История» после обновления данных.</p></div></div>
              {plan.status === "draft" && <div className="workspace-panel"><CampaignDraftForm key={`${plan.id}:${drafts.find(draft => draft.plan_id === plan.id)?.revision ?? 0}`} planId={plan.id} website={business.website} businessName={business.name} offer={business.offer} initial={drafts.find(draft => draft.plan_id === plan.id)}/></div>}
              <div className="workspace-panel"><CampaignPreparationPanel planId={plan.id} approvedRevision={drafts.find(draft => draft.plan_id === plan.id)?.status === "approved" ? drafts.find(draft => draft.plan_id === plan.id)!.revision : null}/></div>
            </div>)}
            {!!plans.length && <details className="new-budget-period" key={`new-period:${plans.length}`}><summary>Добавить рекламный период</summary><BudgetForm businessId={business.id}/></details>}
          </div>
        </div>;
      })}
    </section>
    )}
    {section === "direct-connection" && (
    <section className="workspace-section" id="direct-connection" aria-labelledby="connections-title">
      <div className="workspace-section-heading"><div><p className="workspace-kicker">Ваши аккаунты</p><h1 id="connections-title">Подключения</h1></div><p>Реклама и аналитика подключаются напрямую к Яндексу.</p></div>
      <div className="workspace-panels"><div className="workspace-panel"><DirectConnection initial={connection}/></div>
        {overview.businesses.map(business => <div className="workspace-panel" key={business.id}><p className="workspace-business-context">{business.name}</p><MetrikaConnection businessId={business.id} website={business.website} initial={analyticsStates.get(business.id)!}/></div>)}
      </div>
      {directConnectionMode() === "legacy" && <DirectBrowserLauncher key={`${connection.connection?.id ?? "no-direct"}:${connection.connection?.status ?? "none"}:${connection.connection?.expired ?? false}`} directConnected={connection.connection?.status === "connected" && !connection.connection.expired}/>}
    </section>
    )}
    {section === "campaign-management" && (
    <section className="workspace-section" id="campaign-management" aria-labelledby="management-title">
      <div className="workspace-section-heading"><div><p className="workspace-kicker">Настройки и решения</p><h1 id="management-title">Управление рекламой</h1></div><p>Состояние кампаний, проверки и причины изменений.</p></div>
      {process.env.AB_BROWSER_ENABLED === "true" && <div className="workspace-panel"><h2>Сравнение вариантов рекламы</h2><p>Для штатного эксперимента нужен отдельный вход браузера сервиса.</p><Link href="/dashboard/experiments">Подключить Яндекс для сравнения →</Link></div>}
      {overview.businesses.length ? overview.businesses.map(business => <div className="workspace-panels" key={business.id}>
        <p className="workspace-business-context">{business.name}</p><CampaignSafetyStatus rows={safetyStates.get(business.id)!}/>
        <div className="workspace-panel"><CampaignControlPanel key={`control:${business.id}`} businessId={business.id}/></div>
        <div className="workspace-panel"><AcquisitionSettingsForm initial={acquisitionSettings.get(business.id)!}/></div>
        <div className="workspace-panel"><OptimizationStatus decisions={decisions.get(business.id)!}/></div>
      </div>) : <div className="workspace-empty"><span aria-hidden="true">↗</span><div><h3>Здесь появится ваша реклама</h3><p>Сначала сохраните описание бизнеса. Затем можно будет подготовить объявления и бюджет.</p><Link href="/dashboard/preparation">К описанию бизнеса →</Link></div></div>}
    </section>
    )}
    {section === "campaign-results" && (
    <section className="workspace-section" id="campaign-results" aria-labelledby="results-title">
      <div className="workspace-section-heading"><div><p className="workspace-kicker">Без сложных отчётов</p><h1 id="results-title">Результаты</h1></div><p>Сколько потратили и что получили. Только подтверждённые данные.</p></div>
      {overview.businesses.length ? overview.businesses.map(business => <div className="workspace-panel" key={business.id}><p className="workspace-business-context">{business.name}</p><CampaignStatisticsPanel businessId={business.id} today={new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())}/></div>) : <div className="workspace-empty"><span aria-hidden="true">▥</span><div><h3>Результатов пока нет</h3><p>Здесь будут расходы, обращения и стоимость привлечения после подключения источников и начала рекламы.</p></div></div>}
    </section>
    )}
    {section === "business-customers" && (
    <section className="workspace-section" id="business-customers" aria-labelledby="customers-title">
      <div className="workspace-section-heading"><div><p className="workspace-kicker">От обращения к оплате</p><h1 id="customers-title">Клиенты</h1></div><p>Обращения и подтверждённые клиенты считаются отдельно.</p></div>
      {overview.businesses.length ? overview.businesses.map(business => <div className="workspace-panel" key={business.id}><p className="workspace-business-context">{business.name}</p><CustomerLedgerPanel businessId={business.id} today={new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())}/></div>) : <div className="workspace-empty"><span aria-hidden="true">◎</span><div><h3>Первые обращения — впереди</h3><p>Добавьте бизнес и подключите сбор обращений. Мы не считаем посещение сайта полученным клиентом.</p></div></div>}
    </section>
    )}
    {section === "activity-history" && (
    <section className="workspace-section activity" id="activity-history" aria-labelledby="history-title">
      <div className="workspace-section-heading"><div><p className="workspace-kicker">Всё прозрачно</p><h1 id="history-title">История действий</h1></div><p>Что изменилось и почему.</p></div>
      {overview.history.length ? <div className="workspace-history">{overview.history.map(event => <article key={event.id}><span className="workspace-history-dot" aria-hidden="true"/><div><time dateTime={event.created_at.toISOString()}>{event.created_at.toLocaleString("ru-RU", { timeZone: "Asia/Yekaterinburg" })}</time><p>{event.explanation}</p></div></article>)}<small>Время Екатеринбурга</small></div> : <div className="workspace-empty"><span aria-hidden="true">↶</span><div><h3>Пока без изменений</h3><p>Подключения, сохранённые настройки и действия с рекламой появятся здесь с объяснениями.</p></div></div>}
    </section>
    )}
  </WorkspaceShell>;
}
