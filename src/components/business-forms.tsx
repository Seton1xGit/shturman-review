"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { BusinessFields } from "./business-fields";

async function save(url: string, data: object): Promise<void> {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(typeof body?.message === "string" ? body.message : "Не удалось сохранить форму");
  }
}

export function BusinessForm() {
  const router = useRouter();
  const [id] = useState(() => crypto.randomUUID());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setPending(true); setError("");
    try {
      await save("/api/businesses", { id, ...Object.fromEntries(fields.entries()) });
      router.refresh();
    } catch (error) { setError(error instanceof Error ? error.message : "Нет связи с сервисом"); setPending(false); }
  }
  return <form className="setup-form" onSubmit={submit} aria-label="Описание бизнеса">
    <h2>Расскажите о своём деле</h2><p>Эти сведения нужны, чтобы подготовить подходящие объявления.</p>
    <BusinessFields/>
    <p className="form-error" role="status">{error}</p>
    <button className="primary-button" disabled={pending}>{pending ? "Сохраняем…" : "Сохранить описание"}</button>
  </form>;
}

export function BudgetForm({ businessId }: { businessId: string }) {
  const router = useRouter();
  const [id] = useState(() => crypto.randomUUID());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setPending(true); setError("");
    try {
      await save(`/api/businesses/${businessId}/budgets`, { id, ...Object.fromEntries(fields.entries()) });
      router.refresh();
    } catch (error) { setError(error instanceof Error ? error.message : "Нет связи с сервисом"); setPending(false); }
  }
  return <form className="setup-form" onSubmit={submit} aria-label="Бюджет на период">
    <h2>Сколько готовы выделить на рекламу?</h2>
    <p>Сохранение бюджета не запускает показы и не списывает деньги.</p>
    <label>Общий предел на период, ₽<input name="amountRubles" inputMode="decimal" required pattern="[0-9]+([.,][0-9]{1,2})?" placeholder="Например: 5000"/></label>
    <div className="date-fields"><label>Начало<input name="startsOn" type="date" required/></label><label>Окончание<input name="endsOn" type="date" required/></label></div>
    <p>Период — от 1 до 90 дней. Настройки налогов и ограничений площадки проверим перед запуском.</p>
    <p className="form-error" role="status">{error}</p>
    <button className="primary-button" disabled={pending}>{pending ? "Сохраняем…" : "Сохранить бюджет"}</button>
  </form>;
}
