import Link from "next/link";

export const workspaceSections = [
  { id: "workspace-overview", href: "/dashboard", label: "Обзор", path: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z" },
  { id: "business-setup", href: "/dashboard/preparation", label: "Подготовка", path: "M9 5V3h6v2M3 7h18v13H3zM3 12h18M10 12v3h4v-3" },
  { id: "campaign-management", href: "/dashboard/advertising", label: "Реклама", path: "m4 10 13-6v16L4 14zM4 10H2v4h2M6 15l2 6h3l-2-5M20 8l2-1M20 12h3M20 16l2 1" },
  { id: "campaign-results", href: "/dashboard/results", label: "Результаты", path: "M4 3v18h17M8 16v-4M13 16V8M18 16V5" },
  { id: "business-customers", href: "/dashboard/customers", label: "Клиенты", path: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" },
  { id: "direct-connection", href: "/dashboard/connections", label: "Подключения", path: "m10 13 4-4M8 16l-2 2a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0M14 8l2-2a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0" },
  { id: "activity-history", href: "/dashboard/history", label: "История", path: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2" },
] as const;

export type WorkspaceSection = typeof workspaceSections[number]["id"];

export function WorkspaceNavigation({ active = "workspace-overview" }: { active?: WorkspaceSection }) {
  return <nav className="workspace-navigation" aria-label="Разделы кабинета">
    {workspaceSections.map(section => <Link key={section.id} href={section.href} aria-current={active === section.id ? "page" : undefined}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={section.path}/></svg>
      <span>{section.label}</span>
    </Link>)}
  </nav>;
}
