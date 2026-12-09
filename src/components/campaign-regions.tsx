"use client";

import Link from "next/link";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import type { RegionState } from "../server/campaigns/regions";
import type { DirectRegion } from "../server/integrations/direct-prerequisites";

export function CampaignRegionsForm({ initial, city, businessName }: { initial: RegionState; city: string; businessName: string }) {
  const router = useRouter();
  const [saved, setSaved] = useState(initial);
  const [selected, setSelected] = useState(initial.regions);
  const [query, setQuery] = useState(city.slice(0, 128));
  const [results, setResults] = useState<DirectRegion[]>([]);
  const [searched, setSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [reload, setReload] = useState(false);
  const sequence = useRef(0), sending = useRef(false);
  const operation = useRef<{ fingerprint: string; id: string } | null>(null);
  const changed = JSON.stringify(selected.map(region => region.id).sort((a,b)=>a-b)) !== JSON.stringify(saved.regions.map(region => region.id).sort((a,b)=>a-b));

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const version = ++sequence.current;
    setSearching(true); setMessage(""); setSearched(false); setResults([]);
    try {
      const response = await fetch("/api/campaign-regions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "search", businessId: saved.businessId, name: query.trim() }) });
      const data = await response.json();
      if (sequence.current !== version) return;
      if (!response.ok) { setReload(response.status === 409); throw Error(data.message ?? "Не удалось найти места показа."); }
      if (data.connectionVersion !== saved.connectionVersion) { setReload(true); throw Error("Подключение изменилось. Обновите места показа."); }
      setResults(data.regions); setSearched(true);
    } catch (error) { if (sequence.current === version) setMessage(error instanceof TypeError ? "Нет связи. Попробуйте поиск позже." : error instanceof Error ? error.message : "Не удалось выполнить поиск."); }
    finally { if (sequence.current === version) setSearching(false); }
  }

  async function save() {
    if (sending.current || !selected.length || !saved.connectionVersion) return;
    sending.current = true; setSaving(true); setMessage("");
    const payload = { action: "save", businessId: saved.businessId, expectedRevision: saved.revision, connectionVersion: saved.connectionVersion, regionIds: selected.map(region => region.id).sort((a,b)=>a-b) };
    const fingerprint = JSON.stringify(payload);
    if (operation.current?.fingerprint !== fingerprint) operation.current = { fingerprint, id: crypto.randomUUID() };
    try {
      const response = await fetch("/api/campaign-regions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...payload, operationId: operation.current.id }) });
      const data = await response.json();
      if (!response.ok) { setReload(response.status === 409); throw Error(data.message ?? "Не удалось сохранить места показа."); }
      setSaved(data.current); setSelected(data.current.regions); operation.current = null; setReload(false);
      setMessage(data.current.verified && data.current.revision === data.applied.revision ? "Места показа сохранены. Реклама ещё не запущена." : "Показан актуальный выбор. Места показа изменились после этой операции или требуют новой проверки.");
      router.refresh();
    } catch (error) { setMessage(error instanceof TypeError ? "Нет связи. Повторите сохранение." : error instanceof Error ? error.message : "Не удалось сохранить места показа."); }
    finally { sending.current = false; setSaving(false); }
  }

  async function refresh() {
    if (sending.current) return;
    sending.current = true; setSaving(true);
    try {
      const response = await fetch(`/api/campaign-regions?businessId=${encodeURIComponent(saved.businessId)}`, { cache: "no-store" });
      const data = await response.json(); if (!response.ok) throw Error(data.message ?? "Не удалось обновить места показа.");
      ++sequence.current; setSearching(false); setResults([]); setSearched(false); setSaved(data); setSelected(data.regions); setReload(false); setMessage("Показаны последние сохранённые места показа."); operation.current = null;
    } catch (error) { setMessage(error instanceof TypeError ? "Нет связи. Попробуйте позже." : error instanceof Error ? error.message : "Не удалось обновить места показа."); }
    finally { sending.current = false; setSaving(false); }
  }

  return <section className="draft-section region-section" aria-label={`Места показа для ${businessName}`}>
    <span className="eyebrow">Места показа</span><h3>Где показывать рекламу</h3>
    <p className="draft-note">Выберите города или области, откуда к вам смогут прийти клиенты. До сохранения поиск ничего не меняет.</p>
    {!saved.connected ? <p>Сначала <Link href="/dashboard/connections">подключите кабинет Директа</Link>. Сохранённые места останутся ниже.</p> : <>
      {!!saved.regions.length && !saved.verified && <p className="form-error">Кабинет изменился. Проверьте и сохраните места показа заново.</p>}
      <form className="setup-form region-search" onSubmit={search}>
        <label>Город или область<input value={query} minLength={2} maxLength={128} required disabled={saving || reload} onChange={event => { ++sequence.current; setSearching(false); setQuery(event.target.value); setResults([]); setSearched(false); }}/></label>
        <button className="text-button" disabled={searching || saving || reload || query.trim().length < 2}>{searching ? "Ищем…" : "Найти"}</button>
      </form>
      {searched && !results.length && <p role="status">Ничего не нашли. Проверьте название города или области.</p>}
      {!!results.length && <fieldset className="region-options" disabled={saving || reload}><legend>Результаты поиска</legend>{results.map(region => {
        const checked = selected.some(item => item.id === region.id);
        return <label key={region.id}><input type="checkbox" checked={checked} disabled={!checked && selected.length >= 50} onChange={() => setSelected(items => checked ? items.filter(item => item.id !== region.id) : [...items, region])}/><span><strong>{region.name}</strong>{!!region.parents.length && <small>{region.parents.join(" · ")}</small>}</span></label>;
      })}</fieldset>}
    </>}
    <div className="region-selected"><h4>{changed ? "Выбрано для сохранения" : "Сохранённые места"}</h4>
      {!selected.length ? <p>Пока ничего не выбрано.</p> : <ul>{selected.map(region => <li key={region.id}><span><strong>{region.name}</strong>{!!region.parents.length && <small>{region.parents.join(" · ")}</small>}</span><button type="button" className="text-button" disabled={saving || !saved.connected || reload} aria-label={`Убрать ${region.name}`} onClick={() => setSelected(items => items.filter(item => item.id !== region.id))}>Убрать</button></li>)}</ul>}
    </div>
    {selected.length >= 50 && <p>Выбрано 50 мест. Чтобы добавить другое, уберите одно из выбранных.</p>}
    {saved.connected && <button type="button" className="primary-button" disabled={saving || searching || reload || !selected.length || (!changed && saved.verified)} onClick={() => void save()}>{saving ? "Сохраняем…" : "Сохранить места показа"}</button>}
    <p className="form-error" role="status">{message}</p>
    {reload && <button type="button" className="text-button" disabled={saving} onClick={() => void refresh()}>Обновить места показа</button>}
  </section>;
}
