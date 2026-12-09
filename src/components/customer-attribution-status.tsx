"use client";
import { useCallback,useEffect,useRef,useState } from "react";
import { customerAttributionStatus,describeAttributionStatus,type CustomerAttributionStatus } from "../lib/customer-attribution-status";
import { customerPaymentTime } from "../lib/customer-history-text";
import { ledgerError,ledgerFetch,ledgerScope } from "../lib/ledger-client";

export function CustomerAttributionStatusPanel({businessId,personId,testMode,blocked,onConfirmed}:{businessId:string;personId:string;testMode:boolean;blocked:boolean;onConfirmed?:(value:boolean)=>void}){
  const [data,setData]=useState<CustomerAttributionStatus|null>(null),[error,setError]=useState(""),[loading,setLoading]=useState(true);
  const sequence=useRef(0),alive=useRef(true);
  const load=useCallback(async()=>{
    const id=++sequence.current;setLoading(true);setData(null);setError("");onConfirmed?.(false);
    try{
      const result=await ledgerFetch(`/api/analytics/customer-attribution-status?${ledgerScope(businessId,testMode,{personId})}`,customerAttributionStatus);
      if(result.businessId!==businessId||result.personId!==personId||result.testMode!==testMode)throw Error("Результат не подходит выбранному клиенту.");
      if(alive.current&&id===sequence.current){setData(result);onConfirmed?.(result.confirmed);}
    }catch(failure){if(alive.current&&id===sequence.current)setError(ledgerError(failure));}
    finally{if(alive.current&&id===sequence.current)setLoading(false);}
  },[businessId,personId,testMode,onConfirmed]);
  useEffect(()=>{
    const requests=sequence;let active=true;alive.current=true;
    if(!blocked)void Promise.resolve().then(()=>{if(active)return load();});
    return()=>{active=false;alive.current=false;requests.current++;};
  },[load,blocked]);
  const current=!blocked&&!loading&&data?.businessId===businessId&&data.personId===personId&&data.testMode===testMode?data:null;
  return <section className="ledger-person-history" aria-label="Связь оплаты с рекламой">
    <h5>Связь оплаты с рекламой</h5>
    {(blocked||loading)&&<p role="status">Читаем актуальный результат проверки…</p>}
    {current&&<><p>{describeAttributionStatus(current)}</p>{current.verifiedAt&&<p className="draft-note">Результат сохранён: {customerPaymentTime(current.verifiedAt)} (Москва).</p>}</>}
    {!blocked&&error&&<p className="form-error" role="alert">Не удалось прочитать результат. Рекламный источник остаётся неподтверждённым. {error}</p>}
    <p className="draft-note">Получение заявки, оплата и подтверждение рекламного источника — разные события.</p>
    <button className="text-button" type="button" disabled={blocked||loading} onClick={()=>void load()}>Обновить результат проверки</button>
  </section>;
}
