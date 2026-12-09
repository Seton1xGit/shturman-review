"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import type { DirectConnections } from "@/server/connections/direct";
import type { DirectAccount } from "@/server/integrations/direct-account";

type ConnectionState = Awaited<ReturnType<DirectConnections["state"]>>;
async function send<T>(payload: object): Promise<T> {
  const response = await fetch("/api/connections/direct", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), cache: "no-store" });
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.message === "string" ? result.message : "Не удалось подключить кабинет");
  return result as T;
}
export function DirectConnection({ initial }: { initial: ConnectionState }) {
  const router = useRouter();
  const [state, setState] = useState(initial);
  const [attemptId, setAttemptId] = useState(initial.attempt?.id ?? "");
  const [review, setReview] = useState<DirectAccount | null>(initial.attempt?.state === "review" ? initial.attempt.account : null);
  const [authorizationUrl, setAuthorizationUrl] = useState("");
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  async function begin() {
    setPending(true); setMessage("");
    try {
      const result = await send<{ attemptId: string; authorizationUrl: string }>({ action: "begin" });
      setAttemptId(result.attemptId); setAuthorizationUrl(result.authorizationUrl); setReview(null); setCode("");
    } catch (error) { setMessage(error instanceof Error ? error.message : "Нет связи с сервисом"); }
    finally { setPending(false); }
  }
  async function redeem(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setPending(true); setMessage("");
    try {
      const result = await send<{ account: DirectAccount }>({ action: "redeem", attemptId, code });
      setReview(result.account); setAuthorizationUrl("");
    } catch (error) { setMessage(error instanceof Error ? error.message : "Нет связи с сервисом"); setAuthorizationUrl(""); }
    finally { setCode(""); setPending(false); }
  }
  async function finish(action: "confirm" | "disconnect") {
    setPending(true); setMessage("");
    try {
      setState(await send<ConnectionState>({ action, attemptId }));
      setReview(null); setAuthorizationUrl(""); setCode("");
      setMessage(action === "confirm" ? "Кабинет подключён. Показы через сервис не запускались." : "Доступ удалён из сервиса. Реклама в самом Яндексе не остановлена.");
      router.refresh();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Нет связи с сервисом"); }
    finally { setPending(false); }
  }
  const connection = state.connection;
  const connected = connection?.status === "connected";
  const expired = connected && connection.expired;
  return <section className="business-card direct-connection" aria-label="Подключение Яндекс Директа">
    <span className="eyebrow">Ваш рекламный кабинет</span><h2>Яндекс Директ</h2>
    {connected ? <p>{expired ? "Нужно обновить доступ к кабинету" : "Подключён кабинет"} <strong>{connection.login}</strong>. Валюта: {connection.currency}.</p> : <p>Подключите свой кабинет, чтобы сервис мог получать статистику и готовить рекламу.</p>}
    {connected && !expired && <p>Доступ к кабинету уже есть. Дополнительный вход не нужен.</p>}
    <p>Подключение не запускает показы и не списывает рекламный бюджет.</p>
    {!state.configured && <p role="status">Подключение Директа ещё не настроено. Ожидаем настройки приложения Яндекса.</p>}
    {authorizationUrl && <div className="connection-steps">
      <p>1. Откройте Яндекс и разрешите доступ к нужному кабинету.</p>
      <a className="text-link" href={authorizationUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Открыть Яндекс для подключения ↗</a>
      <form className="setup-form" onSubmit={redeem} aria-label="Код подключения Директа"><p>2. Скопируйте показанный Яндексом код и вставьте сюда. Пароль Яндекса не нужен.</p>
        <label>Код из Яндекса<input type="password" value={code} onChange={event => setCode(event.target.value)} required minLength={4} maxLength={512} autoComplete="off" spellCheck={false}/></label>
        <button className="primary-button" disabled={pending}>Проверить кабинет</button>
      </form>
    </div>}
    {review && <div className="budget-summary"><h3>Найден кабинет: {review.login}</h3><p>Валюта: {review.currency}. Убедитесь, что это ваш кабинет.</p>
      {connected && <p>После подтверждения он заменит ранее подключённый кабинет в этом сервисе.</p>}
      <button className="primary-button" disabled={pending} onClick={() => finish("confirm")}>Это мой кабинет — подключить</button>
    </div>}
    <p className="form-error" role="status">{message}</p>
    <button className="primary-button" disabled={pending || !state.configured} onClick={begin}>{pending ? "Подождите…" : authorizationUrl || review ? "Начать подключение заново" : connected ? "Подключить заново" : "Подключить Яндекс Директ"}</button>
    {connected && <div className="connection-disconnect"><p>Отключение удалит доступ из сервиса. Оно не останавливает кампании в Яндексе. Отозвать разрешение полностью можно в настройках Яндекс ID.</p><button className="text-button" disabled={pending} onClick={() => finish("disconnect")}>Удалить доступ из сервиса</button></div>}
  </section>;
}
