"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import type { CampaignDraft, DraftCopy } from "../server/campaigns/drafts";

function lines(value: string) { return value.split(/\r?\n/).map(line=>line.trim()).filter(Boolean); }
function suggested(value: string, limit: number, wordLimit: number) {
  return value.length<=limit && value.split(/\s+/).every(word=>word.length<=wordLimit) ? value : "";
}
export function CampaignDraftForm({ planId, website, businessName, offer, initial }: { planId: string; website: string; businessName: string; offer: string; initial?: CampaignDraft }) {
  const router=useRouter();
  const [id]=useState(()=>initial?.id ?? crypto.randomUUID());
  const [saved,setSaved]=useState(initial);
  const [titleLines,setTitleLines]=useState(initial?.copy.titles.join("\n") ?? suggested(businessName,56,22));
  const [textLines,setTextLines]=useState(initial?.copy.texts.join("\n") ?? suggested(offer,81,23));
  const [href,setHref]=useState(initial?.copy.href ?? website);
  const [pending,setPending]=useState(false);
  const [message,setMessage]=useState("");
  const operation=useRef<{fingerprint:string;id:string}|null>(null);
  const copy: DraftCopy={titles:lines(titleLines),texts:lines(textLines),href:href.trim()};
  const changed=!saved || copy.href!==saved.copy.href || JSON.stringify(copy.titles)!==JSON.stringify(saved.copy.titles) || JSON.stringify(copy.texts)!==JSON.stringify(saved.copy.texts);
  async function send(action:"save"|"approve") {
    const payload={action,id,expectedRevision:saved?.revision ?? 0,...(action==="save" ? {planId,copy} : {})};
    const fingerprint=JSON.stringify(payload);
    if (operation.current?.fingerprint!==fingerprint) operation.current={fingerprint,id:crypto.randomUUID()};
    setPending(true); setMessage("");
    try {
      const response=await fetch("/api/campaign-drafts",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...payload,operationId:operation.current.id})});
      const data=await response.json();
      if (!response.ok) throw new Error(typeof data.message==="string" ? data.message : "Не удалось сохранить черновик");
      setSaved(data); operation.current=null;
      setMessage(action==="save" ? "Черновик сохранён. В Яндекс ничего не отправлено." : "Тексты подтверждены. Показы ещё не запущены.");
      router.refresh();
    } catch(error) { setMessage(error instanceof Error ? error.message : "Нет связи с сервисом. Повторите сохранение."); }
    finally { setPending(false); }
  }
  function submit(event:FormEvent<HTMLFormElement>) { event.preventDefault(); void send("save"); }
  return <section className="draft-section" aria-label={`Объявление для ${businessName}`}>
    <div className="draft-heading"><div><span className="eyebrow">Подготовка объявления</span><h3>Проверим, что увидит клиент</h3></div><span className="draft-status">{saved?.status==="approved" && !changed ? "Тексты подтверждены" : "Черновик"}</span></div>
    <p className="draft-note">Начальные тексты взяты из вашего описания. Уточните предложение, не добавляя неподтверждённые скидки и обещания.</p>
    <div className="draft-grid">
      <form className="setup-form draft-form" onSubmit={submit} aria-label={`Черновик для ${businessName}`}>
        <fieldset disabled={pending}>
          <label>Заголовки — по одному на строку<textarea name="titles" required value={titleLines} onChange={event=>setTitleLines(event.target.value)} aria-describedby={`title-help-${planId}`}/></label>
          <small id={`title-help-${planId}`}>От 1 до 7 вариантов. До 56 символов в каждом.</small>
          <label>Тексты — по одному на строку<textarea name="texts" required value={textLines} onChange={event=>setTextLines(event.target.value)} aria-describedby={`text-help-${planId}`}/></label>
          <small id={`text-help-${planId}`}>От 1 до 3 вариантов. До 81 символа в каждом.</small>
          <label>Ссылка в объявлении<input name="href" type="url" required value={href} onChange={event=>setHref(event.target.value)} maxLength={1024}/></label>
          <div className="draft-actions"><button className="primary-button" disabled={pending}>{pending ? "Сохраняем…" : "Сохранить черновик"}</button>
            <button type="button" className="text-button" disabled={pending || changed || saved?.status!=="draft"} onClick={()=>void send("approve")}>Подтвердить тексты</button></div>
        </fieldset>
        <p className="form-error" role="status">{message}</p>
      </form>
      <aside className="ad-preview" aria-label="Пример объявления"><span className="eyebrow">Предпросмотр · Реклама</span><p className="preview-url">{href || "Ссылка на ваш сайт"}</p><h4>{copy.titles.slice(0,2).join(" — ") || "Здесь появится заголовок"}</h4><p>{copy.texts[0] || "Здесь появится предложение для клиента"}</p><small>Пример сочетания. Яндекс может показывать другие варианты из сохранённых текстов.</small></aside>
    </div>
    <div className="draft-next"><strong>Перед запуском ещё нужны</strong><p>Проверенный рекламный кабинет, регион показа, начисления, счётчик обращений и сведения для маркировки. Подтверждение текстов не заменяет эти проверки.</p><button className="primary-button" disabled>Запуск пока недоступен</button><small>Этот черновик ещё не создан в Яндекс Директе. Деньги не расходуются.</small></div>
  </section>;
}
