import { notFound } from "next/navigation";
import { DashboardPage } from "@/components/dashboard-page";
import { workspaceSections } from "@/components/workspace-navigation";

export const dynamic = "force-dynamic";

export default async function DashboardSection({ params }: { params: Promise<{ section: string }> }) {
  const { section } = await params;
  const selected = workspaceSections.find(item => item.href === `/dashboard/${section}`);
  if (!selected) notFound();
  return <DashboardPage section={selected.id}/>;
}
