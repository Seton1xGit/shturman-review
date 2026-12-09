'use client';

import { useEffect, useRef, useState } from 'react';
import type RFB from '@novnc/novnc';
import styles from './direct-browser-desktop.module.css';

export function DirectBrowserDesktop({attemptId}:{attemptId:string}) {
  const screen=useRef<HTMLDivElement>(null), connection=useRef<RFB|null>(null);
  const [message,setMessage]=useState('Подключаем экран…'), [connected,setConnected]=useState(false), [revision,setRevision]=useState(0), [pasting,setPasting]=useState(false);
  useEffect(()=>{
    let active=true,rfb:RFB|undefined;const abort=new AbortController();
    async function open() {
      try {
        const response=await fetch('/api/connections/direct/browser/desktop-auth',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({attemptId}),signal:abort.signal,cache:'no-store'});
        if(!response.ok)throw Error('Экран недоступен. Начните новое подключение или повторите соединение.');
        const state:unknown=await response.json();
        if(!state || typeof state!=='object' || !('password' in state) || typeof state.password!=='string')throw Error('Экран не подтвердил подключение.');
        const {default:RemoteFramebuffer}=await import('@novnc/novnc');
        if(!active || !screen.current)return;
        const url=new URL('/api/connections/direct/browser/desktop-stream',location.href);url.protocol=location.protocol==='https:'?'wss:':'ws:';url.searchParams.set('attemptId',attemptId);
        rfb=new RemoteFramebuffer(screen.current,url.href,{credentials:{password:state.password},shared:true});
        rfb.scaleViewport=true;rfb.resizeSession=false;connection.current=rfb;
        rfb.addEventListener('connect',()=>{if(active){setConnected(true);setMessage('Экран подключён. Нажмите нужное поле и печатайте прямо в окне.');rfb?.focus();}});
        rfb.addEventListener('disconnect',()=>{if(active){setConnected(false);setMessage('Соединение с экраном закрыто. Можно повторить соединение.');}});
        rfb.addEventListener('securityfailure',()=>{if(active){setConnected(false);setMessage('Доступ к экрану не подтверждён. Начните новое подключение.');}});
      }catch(error){if(active){setConnected(false);setMessage(error instanceof Error?error.message:'Не удалось подключить экран.');}}
    }
    void open();
    return()=>{active=false;abort.abort();connection.current=null;rfb?.disconnect();};
  },[attemptId,revision]);
  function layout() {
    const rfb=connection.current;if(!rfb || !connected)return;
    rfb.sendKey(0xffe9,'AltLeft',true);rfb.sendKey(0xffe1,'ShiftLeft',true);rfb.sendKey(0xffe1,'ShiftLeft',false);rfb.sendKey(0xffe9,'AltLeft',false);rfb.focus();
    setMessage('Раскладка в удалённом окне переключена между английской и русской.');
  }
  async function paste() {
    const rfb=connection.current;if(!rfb || !connected || pasting)return;
    setPasting(true);setMessage('Передаём буфер в удалённое окно. Дождитесь вставки…');
    try {
      const text=await navigator.clipboard.readText();
      if(connection.current!==rfb)return;
      if(text.length>4096)throw Error('В буфере слишком большой текст.');
      if([...text].some(character=>character.codePointAt(0)!>255)){setMessage('Вставка поддерживает английские буквы и цифры. Русский текст введите с клавиатуры, переключив раскладку в окне.');return;}
      rfb.clipboardPasteFrom(text);await new Promise(resolve=>setTimeout(resolve,200));
      if(connection.current!==rfb)return;
      rfb.sendKey(0xffe3,'ControlLeft',true);rfb.sendKey(0x76,'KeyV');rfb.sendKey(0xffe3,'ControlLeft',false);rfb.focus();setMessage('Команда вставки отправлена в удалённое окно.');
    }catch{setMessage('Буфер обмена недоступен. Разрешите его чтение для этого сайта или введите текст с клавиатуры.');}finally{setPasting(false);}
  }
  return <div className={styles.desktop}>
    <div className={styles.toolbar}><span>Настоящий браузер на сервере Штурмана</span><button type="button" onClick={layout} disabled={!connected}>Сменить раскладку в окне</button><button type="button" onClick={()=>void paste()} disabled={!connected||pasting}>Вставить из буфера</button>{!connected && <button type="button" onClick={()=>setRevision(n=>n+1)}>Повторить соединение</button>}</div>
    <p className={styles.help}>Клавиатура работает после нажатия на экран. Для русских букв переключите раскладку в удалённом окне. Пароль и код вводите только на странице Яндекса.</p>
    <div ref={screen} className={styles.screen} aria-label="Удалённый браузер Яндекса"/>
    <p role="status" className={styles.status}>{message}</p>
  </div>;
}
