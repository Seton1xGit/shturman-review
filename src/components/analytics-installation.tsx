"use client";
import { useEffect, useId, useRef, useState } from "react";
import { z } from "zod";

export const installationDetails=z.object({
  connectionId:z.uuid(),counterId:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  site:z.string().min(1).max(2048),code:z.string().min(1).max(65536),
  checkedAt:z.iso.datetime(),installationVerified:z.literal(false),
});
type Details=z.infer<typeof installationDetails>;

export function AnalyticsInstallation({businessId,connectionId,counterId}:{businessId:string;connectionId:string;counterId:number}) {
  const codeId=useId();
  const [details,setDetails]=useState<Details|null>(null);
  const [pending,setPending]=useState(false);
  const [message,setMessage]=useState("");
  const active=useRef(true);
  const request=useRef<AbortController|null>(null);
  const codeField=useRef<HTMLTextAreaElement>(null);
  useEffect(()=>{active.current=true;return()=>{active.current=false;request.current?.abort();};},[]);

  async function load() {
    request.current?.abort();const controller=new AbortController();request.current=controller;
    setPending(true);setDetails(null);setMessage("");
    try {
      const response=await fetch(`/api/analytics/installation?${new URLSearchParams({businessId})}`,{cache:"no-store",signal:controller.signal});
      const value=await response.json();
      if(!response.ok)throw new Error(typeof value.message==="string" ? value.message : "Не удалось получить код. Попробуйте ещё раз.");
      const parsed=installationDetails.safeParse(value);
      if(!parsed.success||parsed.data.connectionId!==connectionId||parsed.data.counterId!==counterId)throw new Error("Подключение изменилось. Обновите страницу и получите код заново.");
      if(active.current&&!controller.signal.aborted)setDetails(parsed.data);
    } catch(error) {
      if(active.current&&!controller.signal.aborted)setMessage(error instanceof Error ? error.message : "Нет связи с сервисом. Попробуйте ещё раз.");
    } finally {if(active.current&&!controller.signal.aborted)setPending(false);}
  }
  async function copy() {
    if(!details)return;
    try {await navigator.clipboard.writeText(details.code);if(active.current)setMessage("Код скопирован.");}
    catch {if(active.current){codeField.current?.focus();codeField.current?.select();setMessage("Не удалось скопировать автоматически. Код выделен: скопируйте его через меню или Ctrl+C.");}}
  }
  return <section className="analytics-installation" aria-label="Установка кода аналитики">
    <h4>Установите счётчик на сайте</h4>
    <p>Получите код и добавьте его на все страницы сайта перед закрывающим тегом &lt;/head&gt;. В конструкторе сайта используйте раздел подключения Яндекс Метрики.</p>
    <button type="button" className="text-button" disabled={pending} onClick={load}>{pending ? "Получаем код…" : details ? "Получить свежий код" : "Получить код установки"}</button>
    {details&&<div className="installation-details">
      <p>Сайт: <strong>{details.site}</strong><br/>Счётчик № {details.counterId}<br/>Код получен: {new Intl.DateTimeFormat("ru-RU",{dateStyle:"short",timeStyle:"short"}).format(new Date(details.checkedAt))}</p>
      <label htmlFor={codeId}>Код счётчика</label><textarea id={codeId} ref={codeField} readOnly spellCheck={false} rows={8} value={details.code}/>
      <button type="button" className="text-button" onClick={copy}>Скопировать код</button>
      <p className="installation-note">Установка на сайте ещё не проверена. Сам счётчик не определяет успешную заявку или оплату: для этого отдельно подключаются события сайта.</p>
    </div>}
    <p role="status" aria-live="polite">{message}</p>
  </section>;
}
