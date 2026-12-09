import { randomUUID } from "node:crypto";
import { DomainError } from "../errors";
import { browserRpcMaxWireBytes, openBrowserRpcEpoch, openBrowserRpcResponse, sealBrowserRpcRequest, type BrowserRpcBinding, type BrowserRpcCommand } from "./browser-rpc-protocol";

export type BrowserRpcConfiguration = { url: string; key: string };
export class UnknownBrowserRpcOutcome extends DomainError {
  readonly safeAfter: number;
  constructor(safeAfter = Date.now()) {
    super("Ответ браузерной службы не подтверждён. Результат действия неизвестен; автоматический повтор запрещён.", 502);
    this.safeAfter = safeAfter;
  }
}
async function readJson(response: Response) {
  if (!response.ok || response.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json" || !response.body) throw new Error("Unconfirmed browser response");
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > browserRpcMaxWireBytes) { await response.body.cancel(); throw new Error("Browser response limit"); }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > browserRpcMaxWireBytes) { await reader.cancel(); throw new Error("Browser response limit"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

export class DirectBrowserRpcClient {
  private readonly base: URL;
  private readonly secret: string;
  private readonly fetcher: typeof fetch;
  constructor(config: BrowserRpcConfiguration, fetcher: typeof fetch = fetch) {
    let url: URL, raw: Buffer;
    try { url = new URL(config.url); raw = Buffer.from(config.key, "base64"); }
    catch { throw new DomainError("Браузерная служба не настроена.", 503); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/" || raw.length !== 32 || raw.toString("base64") !== config.key) throw new DomainError("Браузерная служба не настроена.", 503);
    this.base = url; this.secret = config.key; this.fetcher = fetcher;
  }
  async call(binding: BrowserRpcBinding, command: BrowserRpcCommand): Promise<Record<string, unknown>> {
    const challenge = randomUUID(), epochUrl = new URL("/epoch", this.base); epochUrl.searchParams.set("challenge", challenge);
    let epoch: string;
    try {
      const response = await this.fetcher(epochUrl, { method: "GET", redirect: "manual", cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(5000), headers: { Accept: "application/json" } });
      epoch = openBrowserRpcEpoch(await readJson(response), challenge, this.secret);
    } catch { throw new DomainError("Браузерная служба недоступна или её подлинность не подтверждена. Команда не отправлена.", 503); }
    const request = sealBrowserRpcRequest(binding, command, this.secret, Date.now(), epoch);
    let outcome;
    try {
      const response = await this.fetcher(new URL("/rpc", this.base), { method: "POST", redirect: "manual", cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(command.action === "start" ? 65000 : 25000),
        headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(request.wire) });
      outcome = openBrowserRpcResponse(await readJson(response), this.secret, request);
    } catch { throw new UnknownBrowserRpcOutcome(request.wire.expiresAt + 2000); }
    if (!outcome.ok) {
      if (outcome.error === "unknown_outcome") throw new UnknownBrowserRpcOutcome(request.wire.expiresAt + 2000);
      throw new DomainError("Браузерная служба не выполнила команду. Проверьте состояние подключения.", outcome.error === "busy" ? 503 : 409);
    }
    return outcome.value;
  }
}
