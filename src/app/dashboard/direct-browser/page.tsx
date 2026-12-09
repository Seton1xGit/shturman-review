import { directConnectionMode } from "../../../server/connections/mode";
import { DirectBrowserDesktopConnection } from '../../../components/direct-browser-desktop-connection';
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import Link from "next/link";
import { getAuth } from "../../../server/auth";
import { loginConfigured } from "../../../server/config";
import { getPool } from "../../../server/db";
import { DirectConnections, directConfiguration } from "../../../server/connections/direct";
import { DirectBrowserConnection } from "../../../components/direct-browser-connection";
import styles from "../../../components/direct-browser-connection.module.css";

export const dynamic = "force-dynamic";
export default async function DirectBrowserWindow() {
  if (!loginConfigured()) redirect("/");
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (!session) redirect("/");
  if (directConnectionMode() === "api") redirect("/dashboard/connections");
  const state = await new DirectConnections(getPool(), directConfiguration()).state(session.user.id);
  return <main className={styles.browserPage}>
    <header className={styles.heading}><h1>Вход в Яндекс</h1><Link href="/dashboard">Вернуться в кабинет</Link></header>
    <p>Это браузер Штурмана на сервере. Телефон, пароль и код вводите только в окне Яндекса ниже.</p>
    {process.env.BROWSER_DESKTOP_ENABLED === 'true' ? <DirectBrowserDesktopConnection directConnected={state.connection?.status === "connected" && !state.connection.expired}/> : <DirectBrowserConnection windowMode directConnected={state.connection?.status === "connected" && !state.connection.expired}/>}
  </main>;
}
