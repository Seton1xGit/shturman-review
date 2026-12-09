"use client";

import { useEffect, useState } from "react";
import { browserConnectionState } from "../lib/direct-browser-connection";
import styles from "./direct-browser-connection.module.css";

const address = "/dashboard/direct-browser";
export function DirectBrowserLauncher({ directConnected }: { directConnected: boolean }) {
  const [status, setStatus] = useState("Отдельный вход ещё не проверен.");
  useEffect(() => {
    if (!directConnected) return;
    const controller = new AbortController(); let reading = false;
    const read = async () => {
      if (reading || controller.signal.aborted) return; reading = true;
      try {
        const response = await fetch("/api/connections/direct/browser", { cache: "no-store", credentials: "same-origin", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
        if (!response.ok) throw Error(); const state = browserConnectionState.parse(await response.json());
        if (!controller.signal.aborted) setStatus(state.current?.status === "connected" ? "Кабинет проверен. Защищённый сеанс сохранён."
          : state.current?.status === "pending" ? "Подключение продолжается в отдельном окне."
            : state.configured && state.verificationAvailable ? "Можно подключить отдельный браузер." : "Отдельный браузер пока недоступен.");
      } catch { if (!controller.signal.aborted) setStatus("Не удалось обновить состояние. Проверить подключение можно в отдельном окне."); }
      finally { reading = false; }
    };
    void read(); const interval = setInterval(() => { if (!document.hidden) void read(); }, 10000);
    const focus = () => { void read(); }; window.addEventListener("focus", focus);
    return () => { controller.abort(); clearInterval(interval); window.removeEventListener("focus", focus); };
  }, [directConnected]);
  return <section className={styles.card} aria-label="Браузер для проверки вариантов рекламы">
    <h3>Проверять варианты рекламы</h3>
    <p>Подключите браузер на сервере в отдельном окне. Там можно нажимать поля Яндекса и печатать прямо в них.</p>
    <p role="status">{directConnected ? status : "Сначала подключите свой кабинет Яндекс Директа выше."}</p>
    {directConnected && <div className={styles.actions}>
      <button className="primary-button" onClick={() => { window.open(address, "shturman-yandex-login", "popup,width=1120,height=900,noopener,noreferrer"); }}>Открыть окно Яндекса</button>
      <a className="text-button" href={address} target="_blank" rel="noopener noreferrer">Открыть в новой вкладке</a>
    </div>}
    <p className={styles.hint}>Подключение само по себе не запускает рекламу. Если браузер запретил новое окно, воспользуйтесь ссылкой в новую вкладку.</p>
  </section>;
}
