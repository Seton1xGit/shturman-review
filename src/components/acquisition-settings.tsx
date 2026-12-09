"use client";
import { useId, useRef, useState } from "react";
import { acquisitionSaveSchema, acquisitionSettingsSchema, type AcquisitionSettings } from "../lib/acquisition-settings";

type Command={operationId:string;expectedRevision:number;amountRubles:string|null};
class SettingsMessage extends Error {}

export function AcquisitionSettingsForm({initial}:{initial:AcquisitionSettings}) {
  const [saved,setSaved]=useState(initial),[amount,setAmount]=useState(initial.amountRubles??""),[busy,setBusy]=useState(false),[error,setError]=useState(""),[message,setMessage]=useState("");
  const [canReload,setCanReload]=useState(false),pending=useRef<Command|null>(null),id=useId();
  const endpoint=`/api/businesses/${initial.businessId}/acquisition-settings`;
  async function responseData(response:Response) {
    const data:unknown=await response.json();
    if(!response.ok) {
      if(response.status===409)setCanReload(true);
      const text=data&&typeof data==="object"&&"message" in data&&typeof data.message==="string"?data.message:"Не удалось сохранить ориентир. Попробуйте ещё раз.";
      throw new SettingsMessage(text);
    }
    return data;
  }
  async function save(clear=false) {
    if(busy)return;
    setBusy(true);setError("");setMessage("");
    const value=clear?null:amount.trim()||null;
    const command=pending.current?.amountRubles===value&&pending.current.expectedRevision===saved.revision?pending.current:{operationId:crypto.randomUUID(),expectedRevision:saved.revision,amountRubles:value};
    pending.current=command;
    try {
      const response=await fetch(endpoint,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(command),cache:"no-store",signal:AbortSignal.timeout(15000)});
      const data=acquisitionSaveSchema.parse(await responseData(response));
      if(data.current.businessId!==initial.businessId||data.operationId!==command.operationId)throw new SettingsMessage("Ответ относится к другой настройке. Загрузите сохранённое значение.");
      setSaved(data.current);setAmount(data.current.amountRubles??"");pending.current=null;setCanReload(false);
      setMessage(data.appliedRevision!==data.current.revision?"Сохранение подтверждено. Показано более позднее сохранённое значение.":data.current.amountRubles===null?"Ориентир убран.":"Ориентир сохранён.");
    } catch(e) {setError(e instanceof SettingsMessage?e.message:"Не удалось сохранить ориентир. Попробуйте ещё раз.");}
    finally {setBusy(false);}
  }
  async function reload() {
    if(busy)return;setBusy(true);setError("");setMessage("");
    try {
      const data=acquisitionSettingsSchema.parse(await responseData(await fetch(endpoint,{cache:"no-store",signal:AbortSignal.timeout(15000)})));
      if(data.businessId!==initial.businessId)throw new SettingsMessage("Ответ относится к другому бизнесу.");
      setSaved(data);setAmount(data.amountRubles??"");pending.current=null;setCanReload(false);setMessage("Сохранённое значение загружено.");
    } catch(e){setError(e instanceof SettingsMessage?e.message:"Не удалось загрузить настройку.");}finally{setBusy(false);}
  }
  return <section className="draft-section" aria-labelledby={`${id}-heading`}>
    <div className="draft-heading"><h3 id={`${id}-heading`}>Желаемая стоимость нового клиента</h3></div>
    <p className="draft-note" id={`${id}-help`}>Сохраним ориентир для оценки результатов. Общий бюджет не изменится.</p>
    <form className="setup-form draft-form" onSubmit={event=>{event.preventDefault();void save();}}>
      <label htmlFor={`${id}-amount`}>Какую сумму на привлечение одного нового клиента считаете приемлемой?</label>
      <input id={`${id}-amount`} name="acquisitionRubles" inputMode="decimal" value={amount} maxLength={24} disabled={busy}
        onChange={event=>{setAmount(event.target.value);setMessage("");}} aria-describedby={`${id}-help ${id}-optional`}/>
      <small id={`${id}-optional`}>В рублях. Можно оставить пустым.</small>
      <div className="preparation-actions">
        <button className="primary-button" type="submit" disabled={busy}>{busy?"Подождите…":"Сохранить ориентир"}</button>
        {saved.amountRubles!==null&&<button className="text-button" type="button" disabled={busy} onClick={()=>void save(true)}>Убрать ориентир</button>}
        {canReload&&<button className="text-button" type="button" disabled={busy} onClick={()=>void reload()}>Загрузить сохранённое значение</button>}
      </div>
      {error&&<p className="form-error" role="alert">{error}</p>}
      {message&&<p role="status">{message}</p>}
    </form>
  </section>;
}
