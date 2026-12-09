'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { browserConnectionState, browserConnectionStatus, browserConnectionCancelled } from '@/lib/direct-browser-connection';
import { DirectBrowserDesktop } from './direct-browser-desktop';
import styles from './direct-browser-connection.module.css';

const endpoint='/api/connections/direct/browser';
async function request(body?:unknown,signal?:AbortSignal):Promise<unknown> {
  const r=await fetch(endpoint,{...(body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{}),signal,cache:'no-store'});
  const value=await r.json();if(!r.ok)throw Error(typeof value.error==='string'?value.error:'Не удалось проверить подключение.');return value;
}
export function DirectBrowserDesktopConnection({directConnected}:{directConnected:boolean}) {
  const router=useRouter(),busy=useRef(false),mounted=useRef(false);
  const [attempt,setAttempt]=useState(''),[phase,setPhase]=useState('loading'),[consent,setConsent]=useState(false),[configured,setConfigured]=useState(false),[ready,setReady]=useState(false),[pending,setPending]=useState(false),[message,setMessage]=useState('');
  useEffect(()=>{
    mounted.current=true;const abort=new AbortController();
    if(directConnected)void request(undefined,abort.signal).then(value=>{if(!mounted.current)return;const state=browserConnectionState.parse(value);setConfigured(state.configured&&state.verificationAvailable);setAttempt(state.current?.id??'');setPhase(state.current?.status==='pending'?'pending':state.current?.status==='connected'?'connected':'idle');}).catch(()=>{if(mounted.current){setPhase('idle');setMessage('Не удалось прочитать подключение. Обновите страницу.');}});
    return()=>{mounted.current=false;abort.abort();};
  },[directConnected]);
  const operation=useCallback(async(action:string,target:string,extra:Record<string,unknown>={})=>{
    if(busy.current)return;busy.current=true;setPending(true);setMessage('');
    try {
      const value=await request({action,attemptId:target,...extra},AbortSignal.timeout(75000));if(!mounted.current)return;
      if(action==='disconnect') {const result=browserConnectionCancelled.parse(value);setAttempt('');setPhase('idle');setReady(false);return result;}
      const result=browserConnectionStatus.parse(value);if(result.attemptId!==target)throw Error('Попытка подключения изменилась.');
      setAttempt(target);setPhase(result.state);setReady(result.state==='pending' && Boolean(result.identityVerificationAvailable));
      if(result.state==='connected')router.refresh();return result;
    }catch(error){if(mounted.current)setMessage(error instanceof Error?error.message:'Не получен ответ. Проверьте подключение.');}
    finally{busy.current=false;if(mounted.current)setPending(false);}
  },[router]);
  useEffect(()=>{
    if(phase!=='pending' || !attempt)return;
    const timer=setInterval(()=>void operation('status',attempt),6000);return()=>clearInterval(timer);
  },[phase,attempt,operation]);
  async function start() {
    if(busy.current)return;
    if(attempt){const result=await operation('disconnect',attempt);if(!result || !('browserClosed' in result) || !result.browserClosed){setMessage('Закрытие прежнего браузера пока не подтверждено. Повторите после проверки подключения.');return;}}
    const target=crypto.randomUUID();setAttempt(target);
    await operation('start',target,{consentVersion:'direct-browser-v1'});
  }
  return <section className={styles.card} aria-label="Браузер для проверки вариантов рекламы">
    <div className={styles.heading}><h3>Вход в Яндекс для проверки вариантов</h3><span className={styles.tag}>{phase==='connected'?'Кабинет проверен':phase==='pending'?'Подключение':'Отдельный вход'}</span></div>
    <p className={styles.intro}>Это отдельный браузер сервиса. Войдите в Яндекс на его экране. Затем Штурман проверит, что открыт ваш рекламный кабинет, и сохранит сеанс защищённо. Само подключение не запускает рекламу.</p>
    {!directConnected?<p>Сначала подключите свой кабинет Яндекс Директа.</p>:!configured && phase!=='loading'?<p>Дополнительное подключение временно недоступно.</p>:null}
    {directConnected && configured && phase!=='loading' && <label className={styles.consent}><input type="checkbox" checked={consent} onChange={event=>setConsent(event.target.checked)} disabled={pending}/>Разрешаю сохранить отдельный сеанс Яндекса для управления рекламой. Его можно отключить в любой момент.</label>}
    <div className={styles.actions}>
      {directConnected && configured && phase!=='loading' && <button className="primary-button" onClick={()=>void start()} disabled={pending||!consent}>{attempt?'Начать подключение заново':'Подключить отдельный браузер'}</button>}
      {attempt && <button className={styles.smallButton} onClick={()=>void operation('status',attempt)} disabled={pending}>Проверить подключение</button>}
      {attempt && ready && <button className="primary-button" onClick={()=>void operation('finish',attempt)} disabled={pending}>Подтвердить этот кабинет</button>}
      {attempt && <button className="text-button" onClick={()=>void operation('disconnect',attempt)} disabled={pending}>Отключить отдельный браузер</button>}
    </div>
    {phase==='pending' && attempt && <DirectBrowserDesktop key={attempt} attemptId={attempt}/>}
    {phase==='connected' && <div className={styles.verified}>Выбранный кабинет подтверждён. Защищённый сеанс сохранён.</div>}
    <p role="status" className={styles.message}>{message || (pending?'Проверяем подключение…':'')}</p>
  </section>;
}
