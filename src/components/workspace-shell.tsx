import type { ReactNode } from "react";
import Link from "next/link";
import { WorkspaceNavigation, workspaceSections, type WorkspaceSection } from "./workspace-navigation";

type Props = Readonly<{ name: string; businessCount: number; budgetCount: number; directConnected: boolean; children?: ReactNode; accountAction?: ReactNode; activeSection?: WorkspaceSection }>;

export function WorkspaceShell({ name, businessCount, budgetCount, directConnected, children, accountAction, activeSection = "workspace-overview" }: Props) {
  const initial = Array.from(name.trim())[0]?.toLocaleUpperCase("ru") ?? "Я";
  const facts = [
    { label: "Описание бизнеса", value: businessCount ? "Описание сохранено" : "Не заполнено", note: businessCount ? "Основа для будущих объявлений" : "Расскажите, чем вы занимаетесь", href: "/dashboard/preparation", ready: businessCount > 0 },
    { label: "Кабинет Директа", value: directConnected ? "Подключён" : "Не подключён", note: "Ваш собственный рекламный кабинет", href: "/dashboard/connections", ready: directConnected },
    { label: "Бюджет на период", value: budgetCount ? "Период сохранён" : "Не задан", note: "Сумма и даты рекламы", href: "/dashboard/preparation", ready: budgetCount > 0 },
  ];
  return <div className="dashboard-shell">
    <a className="workspace-skip" href="#workspace-content">К содержимому</a>
    <aside className="workspace-sidebar">
      <Link className="workspace-brand" href="/" aria-label="Рекламный штурман — главная">
        <span className="workspace-brand-mark"><svg viewBox="0 0 36 36" aria-hidden="true"><path d="m27 9-6 12-12 6 6-12Z" fill="currentColor"/><circle cx="18" cy="18" r="2" fill="#176b52"/></svg></span>
        <span>Штурман<small>Реклама вашего бизнеса</small></span>
      </Link>
      <p className="workspace-menu-label">Рабочее пространство</p>
      <WorkspaceNavigation active={activeSection}/>
      <div className="workspace-sidebar-note"><span aria-hidden="true">↗</span><strong>Ваш бюджет — у вас</strong><p>Пополняйте рекламный кабинет напрямую в Яндексе.</p></div>
    </aside>
    <div className="workspace-stage">
      <header className="workspace-topbar"><p>Личный кабинет <span aria-hidden="true">/</span> <strong>{workspaceSections.find(section => section.id === activeSection)!.label}</strong></p><div className="workspace-account"><span className="workspace-avatar" aria-hidden="true">{initial}</span><span className="workspace-account-name">{name || "Ваш профиль"}</span>{accountAction}</div></header>
      <main className="workspace dashboard-workspace" id="workspace-content" tabIndex={-1}>
        {activeSection === "workspace-overview" && <section className="workspace-overview" id="workspace-overview" aria-labelledby="workspace-title">
          <div className="workspace-hero"><div><p className="workspace-kicker">Всё в одном месте</p><h1 id="workspace-title">Реклама вашего бизнеса</h1><p className="workspace-subtitle">{businessCount ? "Настройки, рекламные кампании и результаты — простым языком." : "Начните с описания. Затем подключите кабинет и задайте бюджет."}</p></div><Link className="workspace-quick-action" href={businessCount && budgetCount ? "/dashboard/advertising" : "/dashboard/preparation"}>{businessCount && budgetCount ? "Перейти к рекламе" : "Начать подготовку"}<span aria-hidden="true">↗</span></Link></div>
          <div className="workspace-facts" aria-label="Сохранённые настройки">{facts.map(fact => <Link key={fact.label} className="workspace-fact" href={fact.href}><span className={`workspace-fact-icon${fact.ready ? " is-saved" : ""}`} aria-hidden="true">{fact.ready ? "✓" : "+"}</span><div><p>{fact.label}</p><strong>{fact.value}</strong><small>{fact.note}</small></div><span className="workspace-fact-arrow" aria-hidden="true">↗</span></Link>)}</div>
        </section>}
        {children}
      </main>
      <footer className="workspace-footer"><span>Штурман · реклама без лишних сложностей</span><span>Каждое изменение — в истории</span></footer>
    </div>
  </div>;
}
