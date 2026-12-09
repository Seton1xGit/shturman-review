"use client";
import {useCallback,useEffect,useId,useRef,useState} from "react";
import {parseVerification,type VerificationState} from "@/lib/analytics-verification";
type Props={businessId:string;connectionId:string;counterId:number;goalId:number;website:string;disabled?:boolean;onBusy:(busy:boolean)=>void};
const errors={unavailable:"Метрика временно не отвечает. Попробуйте проверить позже.",unauthorized:"Обновите доступ к Метрике.",forbidden:"Проверьте права доступа к счётчику.",quota:"Метрика просит подождать перед следующим чтением.",invalid_response:"Ответ Метрики не подтвердил результат. Попробуйте позже.",configuration_changed:"Сайт или правило цели изменились. Проверьте настройки аналитики."};
const format=(date:string)=>new Date(date).toLocaleString("ru-RU");
export function AnalyticsVerificationPanel({businessId,connectionId,counterId,goalId,website,disabled,onBusy}:Props){
 const [verification,setVerification]=useState<VerificationState>(null),[loaded,setLoaded]=useState(false),[pending,setPending]=useState(false),[message,setMessage]=useState("");
 const mounted=useRef(true),busy=useRef(false),request=useRef<AbortController|null>(null),code=useRef<HTMLTextAreaElement>(null);const codeId=useId();
 const parse=useCallback((body:unknown)=>parseVerification(body,{businessId,connectionId,counterId,goalId,website}),[businessId,connectionId,counterId,goalId,website]);
 const read=useCallback(async(signal:AbortSignal)=>{const response=await fetch(`/api/analytics/verification?${new URLSearchParams({businessId})}`,{cache:"no-store",signal});const body=await response.json();if(!response.ok)throw new Error(typeof body.message==="string"?body.message:"Не удалось прочитать проверку.");const value=parse(body);if(mounted.current&&!signal.aborted){setVerification(value);setLoaded(true);}return value;},[businessId,parse]);
 useEffect(()=>{mounted.current=true;const controller=new AbortController();request.current=controller;read(controller.signal).catch(()=>{if(mounted.current&&!controller.signal.aborted){setMessage("Не удалось прочитать проверку. Нажмите кнопку, чтобы проверить сохранённое состояние.");setLoaded(true);}});return()=>{mounted.current=false;request.current?.abort();controller.abort();};},[read]);
 async function run(){
  if(busy.current)return;busy.current=true;setPending(true);setMessage("");onBusy(true);request.current?.abort();const controller=new AbortController();request.current=controller;
  try{
   const saved=await read(controller.signal);if(saved?.state==="confirmed")return;
   const operation=saved?.state==="waiting"?{businessId,action:"check",verificationId:saved.id}:{businessId,action:"begin"};
   const response=await fetch("/api/analytics/verification",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(operation),cache:"no-store",signal:controller.signal});const body=await response.json();if(!response.ok)throw new Error(typeof body.message==="string"?body.message:"Не удалось выполнить проверку.");const value=parse(body);if(mounted.current&&!controller.signal.aborted)setVerification(value);
  }catch{if(mounted.current&&!controller.signal.aborted)setMessage("Проверка не завершилась. Нажмите ещё раз: сначала прочитаем сохранённый результат.");}
  finally{busy.current=false;if(mounted.current)setPending(false);onBusy(false);}
 }
 async function copy(){const value=code.current?.value;if(!value)return;try{await navigator.clipboard.writeText(value);if(mounted.current)setMessage("Код проверки скопирован.");}catch{code.current?.focus();code.current?.select();if(mounted.current)setMessage("Код выделен. Скопируйте его через меню или Ctrl+C.");}}
 const waiting=verification?.state==="waiting",confirmed=verification?.state==="confirmed";
 return <section className="analytics-installation installation-details" aria-label="Проверка установки аналитики">
  <h4>Проверим связь с сайтом</h4>
  <p>Отправим отдельное проверочное событие с вашего сайта и найдём его в Метрике. Оно не считается обращением или клиентом.</p>
  {verification?.state==="stale"&&<p>Сайт или подключение изменились. Нужна новая проверка.</p>}
  {verification?.state==="expired"&&<p>Срок проверки закончился. Начните новую: прежняя ссылка больше не подтверждает установку.</p>}
  {waiting&&<>
   <p>1. После основного кода счётчика разместите на сайте эту вставку. Если сайт вам настраивает специалист, передайте код ему.</p>
   <label htmlFor={codeId}>Код проверки установки</label><textarea id={codeId} ref={code} readOnly rows={6} spellCheck={false} value={verification.code??""}/>
   <button type="button" className="text-button" onClick={copy}>Скопировать код проверки</button>
   <p>2. После установки откройте сайт по этой ссылке в новом окне. Откроется именно ваш сайт. Ссылка действует до {format(verification.expiresAt)}.</p>
   <a className="text-button" href={verification.entryUrl} target="_blank" rel="noopener noreferrer">Открыть сайт для проверки</a>
   <p>3. Вернитесь сюда и проверьте результат в Метрике. Данные могут появиться с задержкой.</p>
   {verification.checkedAt&&<p>Проверено {format(verification.checkedAt)}. {verification.errorCode?errors[verification.errorCode]:verification.result?.quality.reliable?"Событие по этой ссылке пока не обнаружено.":"Данные пока неполные. Подтверждения нет."} Следующее чтение — не раньше {format(verification.nextCheckAt)}.</p>}
  </>}
  {confirmed&&<p>Метрика подтвердила проверочное событие: {format(verification.checkedAt!)}. Это подтверждение связи на момент проверки, а не полученный клиент.</p>}
  <button type="button" className="text-button" disabled={pending||disabled||!loaded||confirmed} onClick={run}>{pending?"Проверяем…":confirmed?"Событие подтверждено Метрикой":waiting?"Проверить результат в Метрике":"Начать проверку установки"}</button>
  <p role="status" aria-live="polite">{message}</p>
 </section>;
}
