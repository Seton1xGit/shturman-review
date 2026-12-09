"use client";

import Image from "next/image";
import { RemoteBrowserSurface } from "./remote-browser-surface";
import type { BrowserSurfaceInput } from "../lib/browser-interaction";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { browserConnectionCancelled, browserConnectionFrame, browserConnectionState, browserConnectionStatus,
  type BrowserConnectionFrame, type BrowserConnectionStatus } from "../lib/direct-browser-connection";
import styles from "./direct-browser-connection.module.css";

const endpoint = "/api/connections/direct/browser";
type Phase = "loading" | "idle" | "pending" | "saved" | "connected" | "unknown";
class RequestError extends Error { constructor(message: string, readonly status: number) { super(message); } }
async function request(value?: unknown, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(endpoint, { method: value ? "POST" : "GET", credentials: "same-origin", cache: "no-store", redirect: "error", signal,
    headers: { Accept: "application/json", ...(value ? { "Content-Type": "application/json" } : {}) }, body: value ? JSON.stringify(value) : undefined });
  const body: unknown = await response.json();
  if (!response.ok) throw new RequestError(body && typeof body === "object" && "message" in body && typeof body.message === "string" ? body.message : "Не удалось проверить подключение.", response.status);
  return body;
}
export function DirectBrowserConnection({ directConnected, windowMode = false }: { directConnected: boolean; windowMode?: boolean }) {
  const router = useRouter(), generation = useRef(0), locked = useRef(false), abort = useRef<AbortController | null>(null);
  const [phase, setPhase] = useState<Phase>(directConnected ? "loading" : "idle"), [configured, setConfigured] = useState(false), [attempt, setAttempt] = useState("");
  const [consent, setConsent] = useState(false), [pending, setPending] = useState(false), [frame, setFrame] = useState<BrowserConnectionFrame | null>(null);
  const [ready, setReady] = useState(false), [message, setMessage] = useState(""), [text, setText] = useState(""), [expiresAt, setExpiresAt] = useState("");
  const inputBusy = useRef(false), lastFrame = useRef<BrowserConnectionFrame | null>(null), readInFlight = useRef<Promise<void> | null>(null);
  const [zoom, setZoom] = useState(false), refreshCallback = useRef<() => Promise<void>>(async () => {}), inputRef = useRef<HTMLInputElement>(null);
  const invalidate = useCallback(() => { ++generation.current; abort.current?.abort(); locked.current = false; }, []);
  useEffect(() => { refreshCallback.current = refresh; });
  useEffect(() => {
    if (phase !== "pending" || ready || !configured || !attempt) return;
    let stopped = false, timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      if (!locked.current && !inputBusy.current) await refreshCallback.current();
      if (!stopped) timer = setTimeout(() => { void update(); }, 6000);
    };
    timer = setTimeout(() => { void update(); }, 0);
    return () => { stopped = true; clearTimeout(timer); };
  }, [phase, ready, configured, attempt]);
  useEffect(() => {
    const id = ++generation.current, controller = new AbortController(); abort.current = controller;
    if (!directConnected) return () => { invalidate(); controller.abort(); };
    request(undefined, controller.signal).then(value => {
      const state = browserConnectionState.parse(value); if (generation.current !== id) return;
      setConfigured(state.configured && state.verificationAvailable); setAttempt(state.current?.id ?? "");
      setExpiresAt(state.current?.expiresAt ?? ""); setPhase(state.current?.status === "connected" ? "saved" : state.current?.status === "pending" ? "pending" : "idle");
    }).catch(() => { if (generation.current === id) { setPhase("unknown"); setMessage("Не удалось прочитать подключение. Обновите страницу."); } });
    return () => { invalidate(); controller.abort(); };
  }, [directConnected, invalidate]);

  function applyStatus(value: BrowserConnectionStatus) {
    setAttempt(value.attemptId);
    if (value.state === "connected") { setPhase("connected"); setReady(false); setFrame(null); setText(""); setExpiresAt(value.expiresAt); }
    else { setPhase("pending"); setReady(value.identityVerificationAvailable ?? false); }
  }
  async function operation(action: (id: number, signal: AbortSignal) => Promise<void>, readOnly = false) {
    if (locked.current) return;
    locked.current = true; const id = ++generation.current, controller = new AbortController(); abort.current = controller;
    setPending(true); setMessage("");
    let releaseRead: (() => void) | undefined;
    if (readOnly) readInFlight.current = new Promise<void>(resolve => { releaseRead = resolve; });
    const timer = setTimeout(() => controller.abort(), 75000);
    try { await action(id, controller.signal); }
    catch (error) {
      if (generation.current === id) {
        if (!readOnly) { setFrame(null); setText(""); setReady(false); setPhase("unknown"); }
        setMessage(error instanceof RequestError ? error.message : "Ответ не получен. Не повторяйте ввод: сначала проверьте состояние подключения.");
      }
    } finally { clearTimeout(timer); if (readOnly) { readInFlight.current = null; releaseRead?.(); } if (generation.current === id) { locked.current = false; setPending(false); } }
  }
  async function nextFrame(target: string, id: number, signal: AbortSignal): Promise<BrowserConnectionFrame | null> {
    const next = browserConnectionFrame.parse(await request({ action: "frame", attemptId: target }, signal));
    if (generation.current !== id) return null;
    if (next.attemptId !== target) throw new RequestError("Получен экран другой попытки. Проверьте подключение.", 409);
    lastFrame.current = next; setFrame(next); if (!next.manualInputAvailable) setText(""); return next;
  }
  function start() { void operation(async (id, signal) => {
    if (attempt) {
      const cancelled = browserConnectionCancelled.parse(await request({ action: "disconnect", attemptId: attempt }, signal));
      if (!cancelled.browserClosed) throw new RequestError("Прежнее разрешение отозвано. Подождите закрытия отдельного браузера и проверьте подключение.", 409);
    }
    const target = crypto.randomUUID(); setAttempt(target); setPhase("pending"); setFrame(null); setText("");
    const value = browserConnectionStatus.parse(await request({ action: "start", attemptId: target, consentVersion: "direct-browser-v1" }, signal));
    if (generation.current !== id) return;
    if (value.attemptId !== target) throw new RequestError("Ответ относится к другой попытке. Проверьте подключение.", 409);
    applyStatus(value); if (value.state === "pending") await nextFrame(target, id, signal);
  }); }
  function refresh() { return operation(async (id, signal) => {
    const value = browserConnectionStatus.parse(await request({ action: "status", attemptId: attempt }, signal));
    if (generation.current !== id || value.attemptId !== attempt) return;
    applyStatus(value); if (value.state === "pending") await nextFrame(attempt, id, signal);
  }, true); }
  async function sendInput(input: BrowserSurfaceInput | { kind: "type"; text: string }, source = frame): Promise<BrowserConnectionFrame | null> {
    if (windowMode && readInFlight.current) await readInFlight.current;
    if (!source) { setMessage("Нажмите «Обновить экран», чтобы получить изображение."); return null; }
    if (source.attemptId !== attempt) { setMessage("Попытка подключения изменилась. Обновите экран."); return null; }
    let current = source;
    const recent = lastFrame.current;
    if (windowMode && recent && recent.frameId !== source.frameId) {
      const previousField = input.kind === "click" ? source.interaction?.fields.find(field => input.x >= field.x && input.y >= field.y && input.x < field.x + field.width && input.y < field.y + field.height) : undefined;
      const sameField = previousField && recent.interaction?.fields.some(field => field.target === previousField.target && field.x === previousField.x && field.y === previousField.y && field.width === previousField.width && field.height === previousField.height);
      if (!recent.interaction || !source.interaction || recent.interaction.pageId !== source.interaction.pageId || (input.kind === "click" ? !sameField : recent.interaction.inputTarget !== source.interaction.inputTarget)) {
        setMessage("Экран изменился. Выберите поле заново."); return null;
      }
      current = recent;
    }
    let next: BrowserConnectionFrame | null = null;
    await operation(async (id, signal) => {
      const value = browserConnectionStatus.parse(await request({ action: "input", attemptId: attempt, frameId: current.frameId, input }, signal));
      if (generation.current !== id || value.attemptId !== attempt) return;
      applyStatus(value); if (value.state === "pending") {
        next = await nextFrame(attempt, id, signal);
        if (!windowMode && generation.current === id && (input.kind === "click" || input.kind === "key" && input.key === "Tab")) {
          requestAnimationFrame(() => { if (generation.current === id) inputRef.current?.focus(); });
        }
      }
    });
    return next;
  }
  function clickScreen(event: MouseEvent<HTMLButtonElement>) {
    if (!frame || pending || !frame.manualInputAvailable) return;
    if (!event.detail) { setMessage("Для выбора поля клавиатурой нажмите «Следующее поле»."); return; }
    const image = event.currentTarget.querySelector("img"); if (!image) return;
    const rect = image.getBoundingClientRect();
    const x = Math.floor((event.clientX - rect.left) * frame.width / rect.width), y = Math.floor((event.clientY - rect.top) * frame.height / rect.height);
    if (x >= 0 && y >= 0 && x < frame.width && y < frame.height) void sendInput({ kind: "click", x, y });
  }
  function type(event: FormEvent<HTMLFormElement>) { event.preventDefault(); if (locked.current) return; const value = text; setText(""); if (value) void sendInput({ kind: "type", text: value }); }
  function finish() { void operation(async (id, signal) => {
    setFrame(null); setText(""); const value = browserConnectionStatus.parse(await request({ action: "finish", attemptId: attempt }, signal));
    if (generation.current === id && value.attemptId === attempt) { applyStatus(value); router.refresh(); }
  }); }
  function resume() { void operation(async (id, signal) => {
    const value = browserConnectionStatus.parse(await request({ action: "resume", attemptId: attempt }, signal));
    if (generation.current === id && value.attemptId === attempt) { applyStatus(value); setMessage("Сеанс восстановлен, принадлежность кабинета проверена."); }
  }); }
  function cancel() { void operation(async (id, signal) => {
    const value = browserConnectionCancelled.parse(await request({ action: "disconnect", attemptId: attempt }, signal));
    if (generation.current !== id || value.attemptId !== attempt) return;
    setAttempt(""); setFrame(null); setText(""); setReady(false); setPhase("idle"); setExpiresAt("");
    setMessage(value.browserClosed ? "Браузер закрыт, его разрешение отозвано." : "Разрешение отозвано. Закрытие отдельного браузера пока не подтверждено."); router.refresh();
  }); }
  const active = phase === "pending" || phase === "unknown";
  return <section className={styles.card} aria-label="Браузер для проверки вариантов рекламы" aria-busy={pending}>
    <div className={styles.heading}><h3>Проверять варианты рекламы</h3><span className={styles.tag}>{phase === "connected" ? "Кабинет проверен" : phase === "saved" ? "Сеанс сохранён" : active ? "Подключение" : "Отдельный вход"}</span></div>
    <p className={styles.intro}>Для сравнения вариантов Штурману нужен отдельный вход в Яндекс. Вы подтверждаете его здесь. Сеанс сохраняется защищённо и используется только с вашим рекламным кабинетом.</p>
    {!directConnected ? <p className={styles.hint}>Сначала подключите свой кабинет Яндекс Директа выше.</p> : !configured && phase !== "loading" ? <p role="status" className={styles.hint}>Дополнительное подключение временно недоступно. Ваше основное подключение Директа сохраняется.</p> : null}
    {phase === "loading" && <p role="status">Проверяем подключение…</p>}
    {(phase === "connected" || phase === "saved") && <div className={styles.verified}><strong>{phase === "connected" ? "Выбранный кабинет подтверждён." : "Защищённый сеанс сохранён."}</strong>{expiresAt && <p>Действует до {new Date(expiresAt).toLocaleString("ru-RU", { timeZone: "Asia/Yekaterinburg" })} по времени Екатеринбурга.</p>}<p>Это подключение само по себе не запускает показы.</p></div>}
    {directConnected && configured && !active && phase !== "loading" && <label className={styles.consent}><input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} disabled={pending}/>Разрешаю сохранить отдельный сеанс Яндекса для управления рекламой. Его можно отключить в любой момент.</label>}
    <div className={styles.actions}>
      {directConnected && configured && !active && phase !== "loading" && <button className="primary-button" disabled={pending || !consent} onClick={start}>{attempt ? "Подключить заново" : "Подключить отдельный браузер"}</button>}
      {(phase === "saved" || phase === "connected") && configured && <button className={styles.smallButton} disabled={pending} onClick={resume}>Проверить и восстановить сеанс</button>}
      {active && attempt && <button className={styles.smallButton} disabled={pending} onClick={refresh}>Обновить экран</button>}
      {ready && active && <button className="primary-button" disabled={pending} onClick={finish}>Подтвердить этот кабинет</button>}
      {!!attempt && <button className="text-button" disabled={pending} onClick={cancel}>Отключить отдельный браузер</button>}
    </div>
    {windowMode && frame && active && <RemoteBrowserSurface frame={frame} refreshing={pending && !inputBusy.current} onInput={sendInput} onBusy={value => { inputBusy.current = value; }}/>}
    {!windowMode && frame && active && <div className={styles.screen}><div className={styles.screenLabel}><strong>Отдельный браузер Яндекса</strong><span>Выберите поле или кнопку на изображении</span><button type="button" className="text-button" onClick={() => setZoom(value => !value)}>{zoom ? "Уменьшить экран" : "Увеличить экран"}</button></div><button type="button" style={zoom ? { width: frame.width } : undefined} className={styles.imageButton} onClick={clickScreen} disabled={pending || !frame.manualInputAvailable} aria-label="Выбрать поле на экране Яндекса"><Image className={styles.image} src={`data:image/png;base64,${frame.data}`} alt="Экран отдельного браузера Яндекса" width={frame.width} height={frame.height} unoptimized draggable={false}/></button></div>}
    {!windowMode && frame?.manualInputAvailable && active && <><form className={styles.controls} onSubmit={type}><label>Ввод в выбранное поле<input ref={inputRef} type="password" value={text} onChange={event => setText(event.target.value)} autoComplete="off" spellCheck={false} maxLength={4096} aria-describedby="browser-field-help"/></label><button className={styles.smallButton} disabled={pending || !text}>Ввести</button></form><p id="browser-field-help" className={styles.hint}>Выберите поле на изображении, затем печатайте здесь и нажмите «Ввести». Значение скрыто и очищается после отправки.</p><div className={styles.actions}><button className={styles.smallButton} disabled={pending} onClick={() => void sendInput({ kind: "key", key: "Tab" })}>Следующее поле</button><button className={styles.smallButton} disabled={pending} onClick={() => void sendInput({ kind: "key", key: "Enter" })}>Подтвердить ввод</button><button className={styles.smallButton} disabled={pending} onClick={() => void sendInput({ kind: "key", key: "Backspace" })}>Удалить символ</button></div></>}
    <p className={styles.message} role="status" aria-live="polite">{pending ? "Проверяем Яндекс. Дождитесь ответа…" : message}</p>
  </section>;
}
