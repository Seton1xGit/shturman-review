"use client";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {AnalyticsVerificationPanel} from "./analytics-verification";
import { analyticsOperation, analyticsOperations, checkOperationScope, type AnalyticsOperation } from "@/lib/analytics-setup";

type Props={businessId:string;sourceId:string;website:string;counterId?:number;mode:"counter"|"goals";disabled?:boolean;onBusy:(value:boolean)=>void;onConnected?:()=>Promise<void>};
export function AnalyticsPreparation({businessId,sourceId,website,counterId,mode,disabled,onBusy,onConnected}:Props) {
  const [operations,setOperations]=useState<AnalyticsOperation[]>([]);
  const [pending,setPending]=useState(false),[loaded,setLoaded]=useState(false),[message,setMessage]=useState("");
  const active=useRef(true),busy=useRef(false),request=useRef<AbortController|null>(null),commandIds=useRef(new Map<string,string>());
  const eventCode=useRef<HTMLTextAreaElement>(null);const codeId=useId();
  const relevant=useCallback((rows:AnalyticsOperation[])=>{
    return rows.filter(row=>row.sourceId===sourceId&&(mode==="counter"?row.kind==="counter":row.kind!=="counter")).map(row=>checkOperationScope(row,{businessId,sourceId,website,kind:row.kind,counterId}));
  },[businessId,sourceId,website,counterId,mode]);
  const load=useCallback(async(signal?:AbortSignal)=>{
    const response=await fetch(`/api/analytics/setup?${new URLSearchParams({businessId})}`,{cache:"no-store",signal});const body=await response.json().catch(()=>{throw new Error("Сервис вернул неполный ответ. Проверьте сохранённый результат ещё раз.");});
    if(!response.ok)throw new Error(typeof body.message==="string"?body.message:"Не удалось прочитать настройку аналитики.");
    const parsed=analyticsOperations.safeParse(body);if(!parsed.success)throw new Error("Сервис вернул неполную настройку. Обновите страницу.");
    const rows=relevant(parsed.data.operations);if(active.current&&!signal?.aborted){setOperations(rows);setLoaded(true);}return rows;
  },[businessId,relevant]);
  useEffect(()=>{
    active.current=true;const controller=new AbortController();request.current=controller;
    load(controller.signal).catch(()=>{if(active.current&&!controller.signal.aborted){setMessage("Не удалось прочитать настройку. Нажмите кнопку, чтобы проверить ещё раз.");setLoaded(true);}});
    return()=>{active.current=false;controller.abort();request.current?.abort();};
  },[load]);
  async function run() {
    if(busy.current)return;busy.current=true;setPending(true);setMessage("");onBusy(true);
    request.current?.abort();const controller=new AbortController();request.current=controller;
    try {
      let rows=await load(controller.signal);
      const kinds:AnalyticsOperation["kind"][]=mode==="counter"?["counter"]:["check_goal","lead_goal"];
      for(const kind of kinds) {
        const previous=rows.find(row=>row.kind===kind);const operationId=previous?.id??commandIds.current.get(kind)??crypto.randomUUID();commandIds.current.set(kind,operationId);
        const response=await fetch("/api/analytics/setup",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({businessId,operation:{id:operationId,sourceId,kind}}),cache:"no-store",signal:controller.signal});
        const body=await response.json().catch(()=>{throw new Error("Сервис вернул неполный ответ. Проверьте сохранённый результат ещё раз.");});if(!response.ok)throw new Error(typeof body.message==="string"?body.message:"Не удалось проверить настройку.");
        const parsed=analyticsOperation.safeParse(body);if(!parsed.success)throw new Error("Сервис вернул неполную настройку. Проверьте результат ещё раз.");
        const result=checkOperationScope(parsed.data,{businessId,sourceId,website,kind,counterId});
        if(result.id!==operationId)throw new Error("Номер настройки изменился. Проверьте результат ещё раз.");
        if(!active.current||controller.signal.aborted)return;
        rows=[...rows.filter(row=>row.kind!==kind),result];setOperations(rows);
        if(result.state!=="verified"){if(active.current)setMessage(result.message);return;}
        if(kind==="counter") {
          if(result.connectionConfirmed)await onConnected?.();
          else if(active.current)setMessage(result.connectionMessage??"Счётчик подготовлен. Обновите подключение и выберите его.");
          return;
        }
      }
      if(active.current)setMessage("Настройка сохранена.");
    }catch(error){if(active.current&&!controller.signal.aborted)setMessage(error instanceof TypeError?"Нет связи с сервисом. Нажмите ещё раз: сначала проверим сохранённый результат.":error instanceof Error?error.message:"Не удалось проверить настройку.");}
    finally{busy.current=false;if(active.current)setPending(false);onBusy(false);}
  }
  async function copy() {
    const value=eventCode.current?.value;if(!value)return;
    try{await navigator.clipboard.writeText(value);if(active.current)setMessage("Код события скопирован.");}
    catch{if(active.current){eventCode.current?.focus();eventCode.current?.select();setMessage("Код выделен. Скопируйте его через меню или Ctrl+C.");}}
  }
  const unresolved=operations.some(row=>["sending","unknown"].includes(row.state));
  const stopped=operations.some(row=>["rejected","conflict","stale"].includes(row.state));
  const lead=operations.find(row=>row.kind==="lead_goal"&&row.state==="verified"),check=operations.find(row=>row.kind==="check_goal"&&row.state==="verified");
  const ready=!!lead&&!!check;
  return <section className="analytics-installation analytics-preparation" aria-label={mode==="counter"?"Создание счётчика":"Подготовка учёта обращений"}>
    <h4>{mode==="counter"?"Создадим счётчик для вашего сайта":"Как считать обращения"}</h4>
    <p>{mode==="counter"?`Для сайта ${website} подходящий счётчик не найден. Создадим его в вашем аккаунте Метрики и подключим к сервису.`:"Подготовим отдельные правила для проверки установки и успешно принятой заявки. Нажатие кнопки или ошибка формы не должны считаться обращением."}</p>
    {mode==="goals"&&<ul className="analytics-readiness"><li>Проверка установки: {check?"правило подготовлено":"ещё не подготовлено"}.</li><li>Успешное обращение: {lead?"правило подготовлено":"ещё не подготовлено"}.</li></ul>}
    <button type="button" className="text-button" disabled={pending||disabled||!loaded||stopped||ready} onClick={run}>{pending?"Проверяем настройку…":unresolved?"Проверить результат настройки":mode==="counter"?(operations.some(row=>row.state==="verified")?"Подключить созданный счётчик":"Создать счётчик для моего сайта"):ready?"Правила учёта подготовлены":"Подготовить учёт обращений"}</button>
    {stopped&&<p>Настройка остановлена. {operations.find(row=>["rejected","conflict","stale"].includes(row.state))?.message} Обновите подключение аналитики или проверьте настройки в Метрике.</p>}
    {ready&&<details className="analytics-event-instructions"><summary>Как передавать успешную заявку</summary><p>После установки счётчика добавьте этот вызов в обработчик успешного ответа формы на сайте. Не вызывайте его при нажатии кнопки или ошибке отправки. Это событие означает заявку. Оно не доказывает оплату или появление клиента.</p><label htmlFor={codeId}>Код успешного обращения</label><textarea id={codeId} ref={eventCode} readOnly rows={3} spellCheck={false} value={`ym(${counterId}, 'reachGoal', '${lead.eventName}');`}/><button type="button" className="text-button" onClick={copy}>Скопировать код события</button></details>}
    {mode==="goals"&&ready&&counterId&&<AnalyticsVerificationPanel businessId={businessId} connectionId={sourceId} counterId={counterId} goalId={check.providerId!} website={website} disabled={pending||disabled} onBusy={onBusy}/>}
    <p className="installation-note">{mode==="counter"?"Создание счётчика не запускает рекламу и не подтверждает установку на сайте.":"Установите код на сайте. Затем нужно проверить, что успешная заявка появилась в Метрике."}</p>
    <p role="status" aria-live="polite">{message}</p>
  </section>;
}
