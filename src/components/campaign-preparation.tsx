"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { campaignPreparationSchema, campaignPreparationLabels, type CampaignPreparation } from "../lib/campaign-preparation";
import { formatRubles } from "../lib/format-money";

type Action = "prepare" | "retry" | "cancel";
type Command = { key: string; action: Action; body: Record<string, string | number> };
const responseSchema = z.object({ preparation: campaignPreparationSchema }).strict();
class PreparationResponseError extends Error {
  constructor(message: string, readonly rejected = false) { super(message); }
}

export function CampaignPreparationPanel({ planId, approvedRevision }: { planId: string; approvedRevision: number | null }) {
  const key = `${planId}:${approvedRevision ?? 0}`;
  const [stored, setStored] = useState<{ key: string; value: CampaignPreparation } | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [retryingRequest, setRetryingRequest] = useState<string | null>(null);
  const pending = useRef<Command | null>(null);
  const latest = useRef<{ key: string; value: CampaignPreparation } | null>(null);
  const inFlight = useRef<{ key: string; controller: AbortController; method: "GET" | "POST" } | null>(null);
  const value = stored?.key === key ? stored.value : null;

  const receive = useCallback(async (method: "GET" | "POST", body?: Command["body"]) => {
    if (method === "GET" && inFlight.current) return null;
    inFlight.current?.controller.abort();
    const controller = new AbortController(); inFlight.current = { key, controller, method };
    try {
      const response = await fetch(`/api/campaigns/preparation${method === "GET" ? `?${new URLSearchParams({ planId })}` : ""}`, {
        method, cache: "no-store", signal: controller.signal,
        ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
      });
      const raw = await response.json().catch(() => { throw new PreparationResponseError("Не удалось прочитать ответ сервиса. Повторите запрос."); });
      if (!response.ok) throw new PreparationResponseError(typeof raw?.message === "string" ? raw.message : "Не удалось получить состояние подготовки.", response.status < 500 && ![408, 429].includes(response.status));
      const parsed = responseSchema.safeParse(raw);
      if (!parsed.success) throw new PreparationResponseError("Получен неполный ответ сервиса. Повторите запрос.");
      const preparation = parsed.data.preparation;
      if (preparation.planId !== planId) throw new Error("Пришёл ответ другого бюджета. Повторите проверку.");
      if (controller.signal.aborted) return null;
      const knownId = latest.current?.key === key ? latest.current.value.id : null;
      const oldControl = method === "POST" && typeof body?.preparationId === "string" && knownId && knownId !== body.preparationId;
      if (!oldControl) { latest.current = { key, value: preparation }; setStored({ key, value: preparation }); }
      setFailure(null); return preparation;
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      return null;
    } finally { if (inFlight.current?.controller === controller) inFlight.current = null; }
  }, [key, planId]);

  useEffect(() => {
    let live = true;
    const refresh = () => { void receive("GET").catch(() => {
      if (live) setFailure({ key, message: "Не удалось обновить состояние. Это не меняет уже сохранённые задачи." });
    }); };
    refresh();
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
    return () => { live = false; clearInterval(timer); if (inFlight.current?.key === key) { inFlight.current.controller.abort(); inFlight.current = null; } };
  }, [receive, key]);

  const send = async (action: Action) => {
    if (working === key || (inFlight.current?.key === key && inFlight.current.method === "POST")) return;
    let command = pending.current?.key === key ? pending.current : null;
    if (!command) {
      if (action === "prepare" && !approvedRevision) return;
      if (action !== "prepare" && !value?.id) return;
      command = { key, action, body: { action, planId, operationId: crypto.randomUUID(),
        ...(action === "prepare" ? { expectedDraftRevision: approvedRevision! } : { preparationId: value!.id! }) } };
      pending.current = command;
    }
    setWorking(key);
    try {
      if (await receive("POST", command.body)) { pending.current = null; setRetryingRequest(null); }
    } catch (error) {
      if (error instanceof PreparationResponseError && error.rejected) { pending.current = null; setRetryingRequest(null); }
      else setRetryingRequest(key);
      setFailure({ key, message: error instanceof Error ? error.message : "Ответ не получен. Повтор запроса безопасен." });
    } finally { setWorking(current => current === key ? null : current); }
  };

  const busy = working === key, unresolved = retryingRequest === key;
  const canStart = !!approvedRevision && !!value && (!value.id || value.state === "cancelled") && (!value.blockers.length || value.state === "cancelled");
  return <section className="draft-section preparation-section" aria-label="Подготовка рекламы">
    <div className="draft-heading"><div><p className="eyebrow">Следующий шаг</p><h3>Подготовить объявления</h3></div><span className="draft-status">Подготовка черновиков</span></div>
    <div className="preparation-summary" aria-live="polite"><strong>{value ? campaignPreparationLabels[value.state] : "Проверяем готовность"}</strong>
      <p>{value?.reason ?? "Получаем сохранённые настройки этого бюджета."}</p>
      {!!value?.updatedAt && <p className="draft-note">Сохранено {new Date(value.updatedAt).toLocaleString("ru-RU")}</p>}
      {!!value?.id && <><progress aria-label="Проверенные шаги подготовки" value={value.progress.completed} max={value.progress.total || 8}/><p>{value.progress.completed} из {value.progress.total} шагов подтверждены</p></>}
    </div>
    {!!value?.blockers.length && <ul className="analytics-readiness">{value.blockers.map(reason => <li key={reason}>{reason}</li>)}</ul>}
    {!approvedRevision && <p className="draft-note">Сначала сохраните и подтвердите текст объявления выше.</p>}
    {value && <p className="draft-note">Закреплено из бюджета: <strong>{formatRubles(value.reservedKopecks)}</strong>. Это резерв для подготовки, а не списание денег.</p>}
    {failure?.key === key && <p className="form-error" role="alert">{failure.message}</p>}
    <div className="preparation-actions">
      {unresolved ? <button className="primary-button" type="button" disabled={busy} onClick={() => { void send(pending.current?.action ?? "prepare"); }}>{busy ? "Отправляем…" : "Повторить запрос"}</button> : <>
        {(!value?.id || value.state === "cancelled") && <button className="primary-button" type="button" disabled={busy || !canStart} onClick={() => { void send("prepare"); }}>{busy ? "Отправляем…" : "Проверить и подготовить"}</button>}
        {value?.canRetry && <button className="text-button" type="button" disabled={busy} onClick={() => { void send("retry"); }}>Повторить проверку</button>}
        {value?.canCancel && <button className="text-button" type="button" disabled={busy} onClick={() => { void send("cancel"); }}>Отменить подготовку</button>}
      </>}
    </div>
    {value?.state === "drafts_ready" && <div className="preparation-next"><h4>Перед платными показами</h4><ul>{value.paidRequirements.map(item => <li key={item}>{item}</li>)}</ul></div>}
    <p className="draft-note">Подготовка продолжится на сервере, даже если закрыть страницу. На этом шаге сервис не отправляет объявления на модерацию и не включает платные показы.</p>
  </section>;
}
