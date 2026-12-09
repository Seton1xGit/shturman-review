"use client";

import Image from "next/image";
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { BrowserInputQueue } from "../lib/browser-input-queue";
import type { BrowserConnectionFrame } from "../lib/direct-browser-connection";
import type { BrowserSurfaceInput } from "../lib/browser-interaction";
import styles from "./direct-browser-connection.module.css";

const keys = new Set(["Enter", "Tab", "Backspace", "Delete", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Escape", "Home", "End"]);
export function RemoteBrowserSurface({ frame, refreshing, onInput, onBusy }: {
  frame: BrowserConnectionFrame; refreshing: boolean;
  onInput: (input: BrowserSurfaceInput, frame: BrowserConnectionFrame) => Promise<BrowserConnectionFrame | null>;
  onBusy: (busy: boolean) => void;
}) {
  const fields = useRef(new Map<string, HTMLTextAreaElement>()), image = useRef<HTMLImageElement>(null);
  const composing = useRef(false), following = useRef(false), pointerTarget = useRef<string | null>(null);
  const callbacks = useRef({ onInput, onBusy }), queue = useRef<BrowserInputQueue | null>(null);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(""), [zoom, setZoom] = useState(false), [keyboardActive, setKeyboardActive] = useState(false);
  useEffect(() => { callbacks.current = { onInput, onBusy }; });
  useEffect(() => {
    const control = new BrowserInputQueue({
      send: (source, input) => callbacks.current.onInput(input, source),
      busy: value => { setBusy(value); callbacks.current.onBusy(value); }, stopped: setMessage,
    });
    queue.current = control;
    const nodes = fields.current;
    return () => { control.dispose(); callbacks.current.onBusy(false); queue.current = null; for (const node of nodes.values()) node.value = ""; nodes.clear(); };
  }, []);
  useEffect(() => {
    queue.current?.update(frame);
    const target = frame.interaction?.inputTarget, node = target ? fields.current.get(target) : undefined;
    if (following.current && node && document.activeElement !== node) node.focus({ preventScroll: true });
  }, [frame]);
  function point(clientX: number, clientY: number) {
    const rect = image.current?.getBoundingClientRect(); if (!rect) return null;
    const x = Math.floor((clientX - rect.left) * frame.width / rect.width), y = Math.floor((clientY - rect.top) * frame.height / rect.height);
    return x >= 0 && y >= 0 && x < frame.width && y < frame.height ? { x, y } : null;
  }
  function click(event: MouseEvent<HTMLButtonElement>) {
    if (busy || !frame.manualInputAvailable || !frame.interaction || !event.detail) return;
    const p = point(event.clientX, event.clientY); if (!p) return;
    following.current = true; setMessage(""); queue.current?.click(p.x, p.y);
  }
  function selectField(event: PointerEvent<HTMLTextAreaElement>, target: string) {
    if (busy) { event.preventDefault(); return; }
    const p = point(event.clientX, event.clientY); if (!p) { event.preventDefault(); return; }
    pointerTarget.current = target; following.current = true; setMessage("");
    if (!queue.current?.click(p.x, p.y)) event.preventDefault();
  }
  function focusField(target: string) {
    following.current = true; setKeyboardActive(true);
    if (pointerTarget.current === target) { pointerTarget.current = null; return; }
    if (frame.interaction?.inputTarget !== target && !busy) {
      const field = frame.interaction?.fields.find(item => item.target === target);
      if (field) queue.current?.click(Math.floor(field.x + field.width / 2), Math.floor(field.y + field.height / 2));
    }
  }
  function keyboard(event: KeyboardEvent<HTMLElement>) {
    if (composing.current || event.nativeEvent.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") { event.preventDefault(); queue.current?.key("ControlOrMeta+A"); return; }
    if (keys.has(event.key)) { event.preventDefault(); queue.current?.key(event.key === "Tab" && event.shiftKey ? "Shift+Tab" : event.key); }
  }
  function takeText(node: HTMLTextAreaElement) { const text = node.value; node.value = ""; if (text) { setMessage(""); queue.current?.insert(text); } }
  return <div className={styles.remoteWindow}>
    <p className={styles.hint}>Нажмите нужное поле в Яндексе и печатайте. Можно вставить скопированный текст. Enter подтверждает ввод, Tab выбирает следующее поле.</p>
    <button type="button" className="text-button" onClick={() => setZoom(value => !value)}>{zoom ? "Уменьшить экран" : "Увеличить экран"}</button>
    <div className={styles.remoteViewport} aria-busy={busy} onBlurCapture={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) following.current = false;
    }}>
      <div className={styles.remoteCanvas} style={zoom ? { width: frame.width } : undefined}>
        <button type="button" className={styles.imageButton} onClick={click} onKeyDown={keyboard} disabled={refreshing} aria-disabled={busy || refreshing || !frame.manualInputAvailable} aria-label="Управлять браузером Яндекса мышью и клавиатурой">
          <Image ref={image} src={`data:image/png;base64,${frame.data}`} alt="Экран отдельного браузера Яндекса" className={styles.image} width={frame.width} height={frame.height} unoptimized draggable={false}/>
        </button>
        {frame.manualInputAvailable && frame.interaction?.fields.filter(field => field.x < frame.width && field.y < frame.height && field.x + field.width > 0 && field.y + field.height > 0).map((field, index) =>
          <textarea key={field.target} ref={node => { if (node) fields.current.set(field.target, node); else fields.current.delete(field.target); }}
            className={styles.remoteField} aria-label={index === 0 ? "Клавиатура выбранного поля Яндекса" : `Поле Яндекса ${index + 1}`}
            style={{ left: `${field.x / frame.width * 100}%`, top: `${field.y / frame.height * 100}%`, width: `${field.width / frame.width * 100}%`, height: `${field.height / frame.height * 100}%` }}
            autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} inputMode="text" onKeyDown={keyboard}
            onPointerDown={event => selectField(event, field.target)} onFocus={() => focusField(field.target)} onBlur={() => setKeyboardActive(false)}
            onInput={event => { if (!composing.current) takeText(event.currentTarget); }}
            onCompositionStart={() => { composing.current = true; }} onCompositionEnd={event => { composing.current = false; takeText(event.currentTarget); }}/>)}
      </div>
    </div>
    <p role="status" className={styles.message}>{message || (busy ? "Передаём ввод в Яндекс…" : keyboardActive ? "Поле выбрано. Можно печатать." : "Нажмите поле Яндекса, чтобы начать ввод.")}</p>
  </div>;
}
