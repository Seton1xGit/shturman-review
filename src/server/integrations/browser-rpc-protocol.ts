import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";

export type BrowserRpcBinding = { owner: string; attemptId: string; connectionId: string; connectionVersion: string; clientId: string; login: string; expiresAt: number };
export type BrowserRpcStorageState = { cookies: unknown[]; origins: unknown[] };
export type BrowserRpcCommand = { action: "start" | "status" | "frame" | "finish" | "disconnect" | "qr" | "qr_frame" } | { action: "activate"; flowId: string } | { action: "restore"; flowId: string; storageState: BrowserRpcStorageState } | { action: "input"; frameId: string; input: { kind: "click"; x: number; y: number } | { kind: "type"; text: string } | { kind: "insert"; text: string; target: string } | { kind: "key"; key: string } };
export type BrowserRpcWire = { v: 1; kind: "request" | "response" | "epoch"; epoch: string; id: string; issuedAt: number; expiresAt: number; iv: string; tag: string; body: string };
export type BrowserRpcRequest = { wire: BrowserRpcWire; binding: BrowserRpcBinding; command: BrowserRpcCommand };
export type BrowserRpcOutcome = { ok: true; value: Record<string, unknown> } | { ok: false; error: "expired" | "busy" | "unavailable" | "identity_mismatch" | "invalid_input" | "unknown_outcome" };
export const browserRpcBootId: string = randomUUID();
export const browserRpcMaxWireBytes = 3 * 1024 * 1024;
const maxPlainBytes = 2 * 1024 * 1024;
const allowedKeys = new Set(["Enter", "Tab", "Backspace", "Delete", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Escape", "Home", "End", "Shift+Tab", "ControlOrMeta+A"]);
const errors = new Set(["expired", "busy", "unavailable", "identity_mismatch", "invalid_input", "unknown_outcome"]);

export class BrowserRpcError extends Error {
  readonly code: string;
  constructor(code = "INVALID") { super("Браузерная команда не подтверждена."); this.name = "BrowserRpcError"; this.code = code; }
}
function invalid(): never { throw new BrowserRpcError(); }
function object(value: unknown, keys?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const record = value as Record<string, unknown>;
  if (keys && (Object.keys(record).length !== keys.length || keys.some(k => !Object.hasOwn(record, k)))) return invalid();
  return record;
}
function number(value: unknown): number { if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return invalid(); return value; }
function string(value: unknown, max: number): string { if (typeof value !== "string" || !value.length || value.length > max) return invalid(); return value; }
function uuid(value: unknown): string {
  const id = string(value, 36);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return invalid();
  return id.toLowerCase();
}
function binding(value: unknown): BrowserRpcBinding {
  const b = object(value, ["owner", "attemptId", "connectionId", "connectionVersion", "clientId", "login", "expiresAt"]);
  const clientId = string(b.clientId, 20), login = string(b.login, 320);
  if (!/^[1-9][0-9]*$/.test(clientId) || login !== login.trim()) return invalid();
  return { owner: string(b.owner, 256), attemptId: uuid(b.attemptId), connectionId: uuid(b.connectionId), connectionVersion: uuid(b.connectionVersion), clientId, login, expiresAt: number(b.expiresAt) };
}
function command(value: unknown): BrowserRpcCommand {
  const c = object(value);
  if (["start", "status", "frame", "finish", "disconnect", "qr", "qr_frame"].includes(String(c.action))) {
    object(c, ["action"]); return { action: c.action as "start" | "status" | "frame" | "finish" | "disconnect" | "qr" | "qr_frame" };
  }
  if (c.action === "activate") { object(c, ["action", "flowId"]); return { action: "activate", flowId: uuid(c.flowId) }; }
  if (c.action === "restore") {
    object(c, ["action", "flowId", "storageState"]); const state = object(c.storageState, ["cookies", "origins"]);
    if (!Array.isArray(state.cookies) || state.cookies.length > 300 || !Array.isArray(state.origins) || state.origins.length > 100
      || Buffer.byteLength(JSON.stringify(state)) > 1024 * 1024) return invalid();
    return { action: "restore", flowId: uuid(c.flowId), storageState: { cookies: state.cookies, origins: state.origins } };
  }
  if (c.action !== "input") return invalid();
  object(c, ["action", "frameId", "input"]); const i = object(c.input); let input: Extract<BrowserRpcCommand, { action: "input" }>["input"];
  if (i.kind === "click") { object(i, ["kind", "x", "y"]); const x = number(i.x), y = number(i.y); if (x > 2048 || y > 2048) return invalid(); input = { kind: "click", x, y }; }
  else if (i.kind === "type") { object(i, ["kind", "text"]); input = { kind: "type", text: string(i.text, 4096) }; }
  else if (i.kind === "insert") { object(i, ["kind", "text", "target"]); input = { kind: "insert", text: string(i.text, 4096), target: string(i.target, 160) }; }
  else if (i.kind === "key") { object(i, ["kind", "key"]); const key = string(i.key, 32); if (!allowedKeys.has(key)) return invalid(); input = { kind: "key", key }; }
  else return invalid();
  return { action: "input", frameId: uuid(c.frameId), input };
}
function outcome(value: unknown): BrowserRpcOutcome {
  const r = object(value);
  if (r.ok === true) { object(r, ["ok", "value"]); return { ok: true, value: object(r.value) }; }
  object(r, ["ok", "error"]);
  if (r.ok !== false || !errors.has(String(r.error))) return invalid();
  return { ok: false, error: r.error as Extract<BrowserRpcOutcome, { ok: false }>["error"] };
}
function key(encoded: string, direction: string) {
  if (typeof encoded !== "string") throw new BrowserRpcError("CONFIGURATION");
  const raw = Buffer.from(encoded, "base64");
  if (raw.length !== 32 || raw.toString("base64") !== encoded) throw new BrowserRpcError("CONFIGURATION");
  return createHmac("sha256", raw).update("browser-rpc:v1:" + direction).digest();
}
function header(wire: BrowserRpcWire) { return Buffer.from(JSON.stringify([1, wire.kind, wire.epoch, wire.id, wire.issuedAt, wire.expiresAt])); }
function seal(kind: "request" | "response" | "epoch", id: string, issuedAt: number, expiresAt: number, value: unknown, secret: string, epoch = browserRpcBootId): BrowserRpcWire {
  let text: string;
  try { text = JSON.stringify(value); } catch { return invalid(); }
  if (!text || Buffer.byteLength(text) > maxPlainBytes) return invalid();
  const iv = randomBytes(12), wire = { v: 1 as const, kind, epoch: uuid(epoch), id, issuedAt, expiresAt, iv: iv.toString("base64url"), tag: "", body: "" };
  const cipher = createCipheriv("aes-256-gcm", key(secret, kind), iv); cipher.setAAD(header(wire));
  wire.body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]).toString("base64url"); wire.tag = cipher.getAuthTag().toString("base64url");
  return wire;
}
function open(value: unknown, kind: "request" | "response" | "epoch", secret: string, now: number): { wire: BrowserRpcWire; value: Record<string, unknown> } {
  number(now); const r = object(value, ["v", "kind", "epoch", "id", "issuedAt", "expiresAt", "iv", "tag", "body"]);
  if (r.v !== 1 || r.kind !== kind) return invalid();
  const wire: BrowserRpcWire = { v: 1, kind, epoch: uuid(r.epoch), id: uuid(r.id), issuedAt: number(r.issuedAt), expiresAt: number(r.expiresAt), iv: string(r.iv, 32), tag: string(r.tag, 32), body: string(r.body, Math.ceil(maxPlainBytes * 4 / 3)) };
  if (wire.issuedAt > now + 2000 || wire.expiresAt <= now || wire.expiresAt <= wire.issuedAt || wire.expiresAt - wire.issuedAt > (kind === "epoch" ? 20000 : 60000)) return invalid();
  const fields = [wire.iv, wire.tag, wire.body];
  if (fields.some(v => !/^[A-Za-z0-9_-]+$/.test(v))) return invalid();
  const bytes = fields.map(v => Buffer.from(v, "base64url"));
  const iv = bytes[0]!, tag = bytes[1]!, body = bytes[2]!;
  if (iv.length !== 12 || tag.length !== 16 || body.length > maxPlainBytes || fields.some((v, i) => bytes[i]!.toString("base64url") !== v)) return invalid();
  try {
    const decipher = createDecipheriv("aes-256-gcm", key(secret, kind), iv); decipher.setAAD(header(wire)); decipher.setAuthTag(tag);
    const decoded = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    return { wire, value: object(JSON.parse(decoded)) };
  } catch { return invalid(); }
}
export function sealBrowserRpcRequest(source: BrowserRpcBinding, action: BrowserRpcCommand, secret: string, now = Date.now(), epoch = browserRpcBootId): BrowserRpcRequest {
  number(now); const b = binding(source), c = command(action); if (b.expiresAt <= now) return invalid();
  return { wire: seal("request", randomUUID(), now, Math.min(now + (c.action === "start" ? 60000 : 20000), b.expiresAt), { binding: b, command: c }, secret, epoch), binding: b, command: c };
}
export function openBrowserRpcRequest(value: unknown, secret: string, now = Date.now()): BrowserRpcRequest {
  const opened = open(value, "request", secret, now), r = object(opened.value, ["binding", "command"]), b = binding(r.binding);
  const c = command(r.command);
  if (b.expiresAt < opened.wire.expiresAt || opened.wire.expiresAt - opened.wire.issuedAt > (c.action === "start" ? 60000 : 20000)) return invalid();
  return { wire: opened.wire, binding: b, command: c };
}
export function sealBrowserRpcResponse(request: BrowserRpcRequest, result: BrowserRpcOutcome, secret: string, now = Date.now()): BrowserRpcWire {
  if (request.wire.expiresAt <= now || now < request.wire.issuedAt - 2000) return invalid();
  return seal("response", request.wire.id, number(now), request.wire.expiresAt, { binding: binding(request.binding), action: request.command.action, outcome: outcome(result) }, secret, request.wire.epoch);
}
export function openBrowserRpcResponse(value: unknown, secret: string, request: BrowserRpcRequest, now = Date.now()): BrowserRpcOutcome {
  const opened = open(value, "response", secret, now), r = object(opened.value, ["binding", "action", "outcome"]);
  if (opened.wire.epoch !== request.wire.epoch || opened.wire.id !== request.wire.id || opened.wire.expiresAt !== request.wire.expiresAt || r.action !== request.command.action || JSON.stringify(binding(r.binding)) !== JSON.stringify(binding(request.binding))) return invalid();
  return outcome(r.outcome);
}
export class BrowserRpcReplayGuard {
  #seen = new Map<string, number>();
  #secret: string;
  #limit: number;
  #epoch: string;
  #lastNow = 0;
  constructor(secret: string, limit = 4096, epoch = browserRpcBootId) {
    key(secret, "request"); if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new BrowserRpcError();
    this.#secret = secret; this.#limit = limit; this.#epoch = uuid(epoch);
  }
  accept(value: unknown, now = Date.now()): BrowserRpcRequest {
    const r = openBrowserRpcRequest(value, this.#secret, now);
    if (now < this.#lastNow) throw new BrowserRpcError("CLOCK_ROLLBACK");
    this.#lastNow = now;
    if (r.wire.epoch !== this.#epoch) throw new BrowserRpcError("STALE_EPOCH");
    for (const [id, expiry] of this.#seen) if (expiry <= now) this.#seen.delete(id);
    if (this.#seen.has(r.wire.id)) throw new BrowserRpcError("REPLAY");
    if (this.#seen.size >= this.#limit) throw new BrowserRpcError("BUSY");
    this.#seen.set(r.wire.id, r.wire.expiresAt); return r;
  }
}

export function sealBrowserRpcEpoch(challenge: string, secret: string, now = Date.now(), epoch = browserRpcBootId): BrowserRpcWire {
  number(now); return seal("epoch", uuid(challenge), now, now + 20000, {}, secret, epoch);
}
export function openBrowserRpcEpoch(value: unknown, challenge: string, secret: string, now = Date.now()): string {
  const opened = open(value, "epoch", secret, now);
  if (opened.wire.id !== uuid(challenge)) return invalid();
  object(opened.value, []); return opened.wire.epoch;
}
