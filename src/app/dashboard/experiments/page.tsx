import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import Link from "next/link";
import { getAuth } from "../../../server/auth";
import { loginConfigured } from "../../../server/config";
import { getPool } from "../../../server/db";
import { DirectConnections, directConfiguration } from "../../../server/connections/direct";
import { ExperimentBrowserConnection } from "../../../components/experiment-browser-connection";
import { WorkspaceShell } from "../../../components/workspace-shell";
import "../dashboard.css";

export const dynamic="force-dynamic";

export default async function ExperimentConnectionPage(){
  if(process.env.AB_BROWSER_ENABLED!=="true")notFound();
  if(!loginConfigured())redirect("/");
  const session=await getAuth().api.getSession({headers:await headers()});
  if(!session)redirect("/");
  const state=await new DirectConnections(getPool(),directConfiguration()).state(session.user.id);
  const connected=state.connection?.status==="connected" && !state.connection.expired;
  return <WorkspaceShell name={session.user.name} activeSection="campaign-management" businessCount={0} budgetCount={0} directConnected={connected}>
    <section className="workspace-section" aria-labelledby="experiment-connection-title">
      <div className="workspace-section-heading"><div><p className="workspace-kicker">Сравнение вариантов</p><h1 id="experiment-connection-title">Вход для экспериментов</h1></div><Link href="/dashboard/advertising">Вернуться к рекламе</Link></div>
      <ExperimentBrowserConnection directConnected={connected}/>
    </section>
  </WorkspaceShell>;
}
