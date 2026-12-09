"use client";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { AnalyticsInstallation } from "./analytics-installation";
import { AnalyticsPreparation } from "./analytics-preparation";
import type { CounterChoice, MetrikaConnections } from "@/server/connections/metrika";

type ConnectionState=Awaited<ReturnType<MetrikaConnections["state"]>>;
export function MetrikaConnection({businessId,website,initial}:{businessId:string;website:string;initial:ConnectionState}) {
  const router=useRouter();
  const [state,setState]=useState(initial);
  const [attemptId,setAttemptId]=useState(initial.attempt?.id??"");
  const [counters,setCounters]=useState<CounterChoice[]|null>(initial.attempt?.state==="review" ? initial.attempt.counters : null);
  const [counterId,setCounterId]=useState("");
  const [authorizationUrl,setAuthorizationUrl]=useState("");
  const [code,setCode]=useState("");
  const [pending,setPending]=useState(false);
  const [message,setMessage]=useState("");
  async function send<T>(payload:object):Promise<T> {
    const response=await fetch("/api/connections/metrika",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({businessId,...payload}),cache:"no-store"});
    const value=await response.json();
    if(!response.ok) throw new Error(typeof value.message==="string" ? value.message : "Не удалось подключить аналитику");
    return value as T;
  }
  async function begin() {
    setPending(true);setMessage("");
    try {
      const value=await send<{attemptId:string;authorizationUrl:string}>({action:"begin"});
      setAttemptId(value.attemptId);setAuthorizationUrl(value.authorizationUrl);setCounters(null);setCounterId("");setCode("");
    } catch(error) { setMessage(error instanceof Error ? error.message : "Нет связи с сервисом"); }
    finally { setPending(false); }
  }
  async function redeem(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();setPending(true);setMessage("");
    try {
      const value=await send<{counters:CounterChoice[]}>({action:"redeem",attemptId,code});
      setCounters(value.counters);setCounterId("");setAuthorizationUrl("");
    } catch(error) { setMessage(error instanceof Error ? error.message : "Нет связи с сервисом");setAuthorizationUrl(""); }
    finally { setCode("");setPending(false); }
  }
  async function finish(action:"confirm"|"disconnect") {
    setPending(true);setMessage("");
    try {
      setState(await send<ConnectionState>(action==="confirm" ? {action,attemptId,counterId:Number(counterId)} : {action}));
      setCounters(null);setAuthorizationUrl("");setCode("");
      setMessage(action==="confirm" ? "Счётчик подключён. Установку кода и приём обращений ещё нужно проверить." : "Доступ удалён из сервиса. Счётчик на сайте продолжает работать.");
      router.refresh();
    } catch(error) { setMessage(error instanceof Error ? error.message : "Нет связи с сервисом"); }
    finally { setPending(false); }
  }

  async function createdCounter() {
    const response=await fetch(`/api/connections/metrika?${new URLSearchParams({businessId})}`,{cache:"no-store"});const value=await response.json();
    if(!response.ok||value.connection?.status!=="connected")throw new Error("Счётчик создан. Обновите подключение, чтобы проверить выбранный сайт.");
    setState(value as ConnectionState);setCounters(null);setAuthorizationUrl("");setCounterId("");setCode("");
    setMessage("Счётчик создан и подключён. Подготовьте учёт обращений и установите код на сайте.");router.refresh();
  }
  const connected=state.connection?.status==="connected";
  return <section className="direct-connection" aria-label="Подключение аналитики">
    <span className="eyebrow">Обращения с сайта</span><h3>Яндекс Метрика</h3>
    <p>Сайт: {website}</p>
    <p>Разрешение позволит читать статистику, создавать цели и передавать подтверждённые результаты. Подключение не запускает рекламу.</p>
    {!state.configured && <p role="status">Подключение аналитики ещё не настроено. Требуется отдельное приложение Яндекса для Метрики.</p>}
    {connected && <p>{state.connection!.expired ? "Нужно обновить доступ" : "Подключён счётчик"}: <strong>{state.connection!.counter_name}</strong>. Приём обращений пока не проверен.</p>}
    {connected&&!state.connection!.expired&&state.configured&&!authorizationUrl&&!counters&&<AnalyticsPreparation key={`goals:${state.connection!.id}:${website}`} businessId={businessId} sourceId={state.connection!.id} website={website} counterId={Number(state.connection!.counter_id)} mode="goals" disabled={pending} onBusy={setPending}/>}
    {connected&&!state.connection!.expired&&state.configured&&!authorizationUrl&&!counters&&<AnalyticsInstallation key={`${state.connection!.id}:${website}`} businessId={businessId} connectionId={state.connection!.id} counterId={Number(state.connection!.counter_id)}/>}
    {authorizationUrl && <div className="connection-steps">
      <p>1. Разрешите доступ к Метрике в своём аккаунте Яндекса.</p>
      <a className="text-link" href={authorizationUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Открыть Яндекс для аналитики ↗</a>
      <form className="setup-form" aria-label="Код подключения аналитики" onSubmit={redeem}>
        <label>2. Код из Яндекса<input type="password" required minLength={4} maxLength={512} autoComplete="off" spellCheck={false} value={code} onChange={event=>setCode(event.target.value)}/></label>
        <button className="primary-button" disabled={pending}>Найти мой сайт</button>
      </form>
    </div>}
    {counters && (counters.length ? <div className="setup-form">
      <label>Выберите счётчик вашего сайта<select value={counterId} onChange={event=>setCounterId(event.target.value)} disabled={pending}>
        <option value="">Выберите счётчик</option>{counters.map(counter=><option key={counter.id} value={counter.id}>{counter.name} — {counter.site}</option>)}
      </select></label>
      <p>Показаны действующие счётчики с полным доступом и точным совпадением домена сайта. Выберите тот, код которого установлен на сайте.</p>
      <button className="primary-button" disabled={pending||!counterId} onClick={()=>finish("confirm")}>Подключить выбранный счётчик</button>
    </div> : <AnalyticsPreparation key={`counter:${attemptId}:${website}`} businessId={businessId} sourceId={attemptId} website={website} mode="counter" disabled={pending||!state.configured} onBusy={setPending} onConnected={createdCounter}/>)}
    <p className="form-error" role="status">{message}</p>
    <button className="primary-button" disabled={pending||!state.configured} onClick={begin}>{pending ? "Подождите…" : authorizationUrl||counters ? "Начать подключение аналитики заново" : connected ? "Обновить подключение аналитики" : "Подключить аналитику"}</button>
    {connected && <div className="connection-disconnect"><p>Удаление доступа не удаляет счётчик. Полностью отозвать разрешение можно в настройках Яндекс ID.</p><button className="text-button" disabled={pending} onClick={()=>finish("disconnect")}>Удалить доступ к аналитике</button></div>}
  </section>;
}
