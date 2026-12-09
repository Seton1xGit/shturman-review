"use client";

import Image from "next/image";
import { useCallback, useEffect, useRef, useState } from "react";
import { browserConnectionCancelled, browserConnectionFrame, browserConnectionState, browserConnectionStatus, type BrowserConnectionFrame } from "../lib/direct-browser-connection";
import styles from "./experiment-browser-connection.module.css";

const endpoint="/api/connections/direct/browser";
type Phase="loading"|"idle"|"starting"|"pending"|"saved"|"connected"|"error";
class ConnectionError extends Error { constructor(message:string,readonly status:number){super(message);} }

async function request(action?:Record<string,unknown>,signal?:AbortSignal):Promise<unknown>{
  const timeout=AbortSignal.timeout(action?.action==="start"?70000:30000);
  const response=await fetch(endpoint,{method:action?"POST":"GET",credentials:"same-origin",cache:"no-store",
    ...(action?{headers:{"Content-Type":"application/json"},body:JSON.stringify(action)}:{}),signal:signal?AbortSignal.any([signal,timeout]):timeout});
  const value:unknown=await response.json();
  if(!response.ok){
    const message=value && typeof value==="object" && "error" in value && typeof value.error==="string" && value.error.length<=500 ? value.error : "Подключение пока недоступно.";
    throw new ConnectionError(message,response.status);
  }
  return value;
}
const errorText=(error:unknown)=>error instanceof ConnectionError?error.message:"Не удалось получить ответ. Проверьте состояние подключения.";

export function ExperimentBrowserConnection({directConnected}:{directConnected:boolean}){
  const [phase,setPhase]=useState<Phase>("loading"),[configured,setConfigured]=useState(false),[consent,setConsent]=useState(false);
  const [attempt,setAttempt]=useState<string|null>(null),[frame,setFrame]=useState<BrowserConnectionFrame|null>(null),[message,setMessage]=useState("");
  const generation=useRef(0),working=useRef(false),mounted=useRef(false);
  const load=useCallback(async()=>{
    const revision=++generation.current;
    try{
      const state=browserConnectionState.parse(await request());
      if(!mounted.current || generation.current!==revision)return;
      setConfigured(state.configured && state.verificationAvailable);setAttempt(state.current?.id??null);setConsent(Boolean(state.current));
      setPhase(state.current?.status==="pending"?"pending":state.current?.status==="connected"?"saved":"idle");
    }catch(error){if(mounted.current && generation.current===revision){setPhase("error");setMessage(errorText(error));}}
  },[]);
  useEffect(()=>{
    mounted.current=true;const revision=++generation.current;
    void request().then(value=>{
      const state=browserConnectionState.parse(value);
      if(!mounted.current || generation.current!==revision)return;
      setConfigured(state.configured && state.verificationAvailable);setAttempt(state.current?.id??null);setConsent(Boolean(state.current));
      setPhase(state.current?.status==="pending"?"pending":state.current?.status==="connected"?"saved":"idle");
    }).catch(error=>{if(mounted.current && generation.current===revision){setPhase("error");setMessage(errorText(error));}});
    return()=>{mounted.current=false;};
  },[]);

  useEffect(()=>{
    if(phase!=="pending" || !attempt)return;
    const controller=new AbortController(),revision=generation.current;
    let timer:ReturnType<typeof setTimeout>|undefined,failures=0;
    const current=()=>mounted.current && !controller.signal.aborted && generation.current===revision;
    const poll=async()=>{
      let readingFrame=false;
      try{
        const status=browserConnectionStatus.parse(await request({action:"status",attemptId:attempt},controller.signal));
        if(!current())return;
        if(status.attemptId!==attempt)throw Error("Unrelated browser attempt");
        if(status.state==="connected"){setFrame(null);setPhase("connected");setMessage("Кабинет проверен. Подключение готово.");return;}
        if(status.identityVerificationAvailable){
          setMessage("Вход подтверждён. Проверяем рекламный кабинет…");
          const completed=browserConnectionStatus.parse(await request({action:"finish",attemptId:attempt},controller.signal));
          if(!current())return;
          if(completed.attemptId!==attempt || completed.state!=="connected")throw Error("Browser identity was not confirmed");
          setFrame(null);setPhase("connected");setMessage("Кабинет проверен. Подключение готово.");return;
        }
        const qr=browserConnectionStatus.parse(await request({action:"qr",attemptId:attempt},controller.signal));
        if(!current())return;
        if(qr.attemptId!==attempt)throw Error("Unrelated browser attempt");
        if(qr.state==="connected"){setFrame(null);setPhase("connected");setMessage("Кабинет проверен. Подключение готово.");return;}
        if(qr.identityVerificationAvailable){timer=setTimeout(()=>void poll(),0);return;}
        readingFrame=true;
        const image=browserConnectionFrame.parse(await request({action:"qr_frame",attemptId:attempt},controller.signal));
        if(!current())return;
        if(image.attemptId!==attempt || image.expiresAt<=Date.now())throw Error("Expired browser image");
        failures=0;setFrame(image);setMessage("Отсканируйте QR-код телефоном и подтвердите вход в нужный аккаунт Яндекса.");
      }catch(error){
        if(!current())return;
        setFrame(null);setMessage(errorText(error));
        if(error instanceof ConnectionError && (error.status===429 || error.status===503 || (readingFrame && (error.status===409 || error.status===502))) && ++failures<3){timer=setTimeout(()=>void poll(),3000);return;}
        setPhase("error");return;
      }
      if(current())timer=setTimeout(()=>void poll(),2500);
    };
    void poll();
    return()=>{controller.abort();if(timer)clearTimeout(timer);};
  },[phase,attempt]);

  async function start(){
    if(working.current || !configured || !directConnected || !consent)return;
    working.current=true;const revision=++generation.current,previous=attempt;
    setPhase("starting");setFrame(null);setMessage("Открываем страницу Яндекса…");
    try{
      if(previous){
        const cancelled=browserConnectionCancelled.parse(await request({action:"disconnect",attemptId:previous}));
        if(cancelled.attemptId!==previous)throw Error("Unrelated browser attempt");
      }
      const id=crypto.randomUUID();setAttempt(id);
      const result=browserConnectionStatus.parse(await request({action:"start",attemptId:id,consentVersion:"direct-browser-v1"}));
      if(!mounted.current || generation.current!==revision)return;
      if(result.attemptId!==id)throw Error("Unrelated browser attempt");
      setPhase(result.state==="connected"?"connected":"pending");
    }catch(error){if(mounted.current && generation.current===revision){setPhase("error");setMessage(errorText(error));}}
    finally{working.current=false;}
  }
  async function resume(){
    if(working.current || !attempt)return;
    working.current=true;const revision=++generation.current;
    setPhase("starting");setMessage("Проверяем сохранённое подключение…");
    try{
      const result=browserConnectionStatus.parse(await request({action:"resume",attemptId:attempt}));
      if(!mounted.current || generation.current!==revision)return;
      if(result.attemptId!==attempt || result.state!=="connected")throw Error("Browser identity was not confirmed");
      setPhase("connected");setMessage("Кабинет проверен. Подключение готово.");
    }catch(error){if(mounted.current && generation.current===revision){setPhase("error");setMessage(errorText(error));}}
    finally{working.current=false;}
  }
  async function disconnect(){
    if(working.current || !attempt)return;
    working.current=true;const revision=++generation.current;
    setPhase("starting");setFrame(null);
    try{
      const result=browserConnectionCancelled.parse(await request({action:"disconnect",attemptId:attempt}));
      if(!mounted.current || generation.current!==revision)return;
      if(result.attemptId!==attempt)throw Error("Unrelated browser attempt");
      setAttempt(null);setPhase("idle");setConsent(false);
      setMessage(result.browserClosed?"Браузер отключён.":"Доступ удалён из сервиса. Закрытие браузера пока не подтверждено.");
    }catch(error){if(mounted.current && generation.current===revision){setPhase("error");setMessage(errorText(error));}}
    finally{working.current=false;}
  }

  const busy=phase==="loading" || phase==="starting";
  return <section className={styles.card} aria-label="Вход для сравнения рекламы">
    <h2>Подключите Яндекс для сравнения вариантов</h2>
    <p>Яндекс проводит такое сравнение в своём веб-интерфейсе. Для него нужен отдельный вход браузера сервиса. Обычное подключение Директа сохраняется.</p>
    {!directConnected && <p className={styles.notice}>Сначала подключите свой рекламный кабинет в разделе «Подключения».</p>}
    {phase!=="loading" && !configured && <p className={styles.notice}>Браузерная служба пока не настроена. Обратитесь к администратору сервиса.</p>}
    {phase!=="connected" && phase!=="saved" && <label className={styles.consent}><input type="checkbox" checked={consent} disabled={busy || phase==="pending"} onChange={event=>setConsent(event.target.checked)}/><span>Разрешаю хранить зашифрованный сеанс Яндекса на сервере для сравнения вариантов моей рекламы.</span></label>}
    <div className={styles.actions}>
      {phase!=="connected" && phase!=="saved" && <button type="button" disabled={busy || !configured || !directConnected || !consent} onClick={()=>void start()}>{attempt?"Получить новый QR-код":"Показать QR-код Яндекса"}</button>}
      {phase==="saved" && <button type="button" disabled={busy} onClick={()=>void resume()}>Проверить сохранённое подключение</button>}
      {attempt && <button type="button" disabled={busy} onClick={()=>void disconnect()}>Отключить браузер</button>}
      {phase==="error" && <button type="button" disabled={busy} onClick={()=>{setPhase("loading");setFrame(null);setMessage("");void load();}}>Проверить состояние</button>}
    </div>
    <p role="status" aria-live="polite">{phase==="loading"?"Проверяем подключение…":message}</p>
    {frame && phase==="pending" && <div className={styles.preview}><Image src={`data:image/png;base64,${frame.data}`} alt="Страница Яндекса с QR-кодом для подтверждения входа" width={frame.width} height={frame.height} unoptimized draggable={false}/></div>}
    {phase==="connected" && <p className={styles.success}>Вход подтверждён и принадлежность кабинета проверена.</p>}
    <p className={styles.note}>Телефон, пароль и личный код в Штурман вводить не нужно. Подключение браузера само по себе не запускает рекламу или эксперимент.</p>
  </section>;
}
