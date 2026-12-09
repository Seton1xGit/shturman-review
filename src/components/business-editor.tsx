"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { businessDescriptionSchema, type BusinessDescription } from "../lib/business-description";
import { BusinessFields } from "./business-fields";

export function BusinessEditor({ businessId }: { businessId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false), [pending, setPending] = useState(false);
  const [current, setCurrent] = useState<BusinessDescription | null>(null);
  const [error, setError] = useState(""), [message, setMessage] = useState(""), [conflict, setConflict] = useState(false);
  const operation = useRef<{ fingerprint: string; id: string } | null>(null);
  const url = `/api/businesses/${businessId}`;

  async function load() {
    setOpen(true); setPending(true); setError(""); setMessage("");
    try {
      const response = await fetch(url, { cache: "no-store" });
      const body = await response.json();
      if (!response.ok) throw new Error(typeof body?.message === "string" ? body.message : "Не удалось загрузить описание.");
      const loaded = businessDescriptionSchema.parse(body);
      if (loaded.businessId !== businessId) throw new Error("Получено описание другого бизнеса.");
      setCurrent(loaded); setConflict(false); operation.current = null;
    } catch (error) { setError(error instanceof Error ? error.message : "Нет связи с сервисом."); }
    finally { setPending(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!current || pending || conflict) return;
    const values = Object.fromEntries(new FormData(event.currentTarget).entries());
    const fingerprint = JSON.stringify([current.contentHash, values]);
    if (operation.current?.fingerprint !== fingerprint) operation.current = { fingerprint, id: crypto.randomUUID() };
    setPending(true); setError(""); setMessage("");
    try {
      const response = await fetch(url, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operationId: operation.current.id, expectedHash: current.contentHash, values }) });
      const body = await response.json();
      if (!response.ok) {
        if (response.status === 409) setConflict(true);
        throw new Error(typeof body?.message === "string" ? body.message : "Не удалось сохранить описание.");
      }
      const saved = businessDescriptionSchema.parse(body.current);
      if (saved.businessId !== businessId) throw new Error("Получено описание другого бизнеса.");
      setCurrent(saved); operation.current = null; setOpen(false);
      setMessage("Описание сохранено. Объявления не переписаны. Показы не запускались."); router.refresh();
    } catch (error) { setError(error instanceof Error ? error.message : "Нет связи с сервисом. Повторите сохранение."); }
    finally { setPending(false); }
  }

  return <div className="business-editor">
    {!open ? <button className="secondary-button" type="button" onClick={load}>Изменить описание</button> : <>
      {current && <form className="setup-form" key={current.contentHash} aria-label="Изменение описания бизнеса" onSubmit={submit}>
        <h3>Описание бизнеса</h3><p>Изменения сохранятся для следующих объявлений. Уже подготовленные объявления нужно проверить отдельно. При смене сайта проверку аналитики нужно пройти заново.</p>
        <fieldset disabled={pending}><BusinessFields values={current.values}/></fieldset>
        <div className="business-editor-actions"><button className="primary-button" disabled={pending || conflict}>{pending ? "Сохраняем…" : "Сохранить изменения"}</button><button type="button" className="secondary-button" disabled={pending} onClick={() => { setOpen(false); setError(""); }}>Отмена</button></div>
      </form>}
      {(!current || conflict) && <button type="button" className="secondary-button" disabled={pending} onClick={load}>{pending ? "Загружаем…" : "Обновить данные"}</button>}
    </>}
    <p role="status" className={error ? "form-error" : "business-editor-message"}>{error || message}</p>
  </div>;
}
