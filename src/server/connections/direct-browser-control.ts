import { z } from "zod";
import { browserInteractionSchema } from "../../lib/browser-interaction";
import { DomainError } from "../errors";
import { DirectBrowserRpcClient } from "../integrations/direct-browser-rpc";
import type { BrowserRpcCommand } from "../integrations/browser-rpc-protocol";
import { DirectBrowserConnections } from "./direct-browser";
import type { DirectBrowserIdentity } from "./direct-browser-identity";
import type { BrowserRpcBinding } from "../integrations/browser-rpc-protocol";

const attemptId = z.uuid();
const input = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("click"), x: z.number().int().min(0).max(2048), y: z.number().int().min(0).max(2048) }).strict(),
  z.object({ kind: z.literal("type"), text: z.string().min(1).max(4096) }).strict(),
  z.object({ kind: z.literal("insert"), text: z.string().min(1).max(4096), target: z.string().min(1).max(160) }).strict(),
  z.object({ kind: z.literal("key"), key: z.enum(["Enter", "Tab", "Backspace", "Delete", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Escape", "Home", "End", "Shift+Tab", "ControlOrMeta+A"]) }).strict(),
]);
export const directBrowserControlRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), attemptId, consentVersion: z.literal("direct-browser-v1") }).strict(),
  ...(["status", "frame", "finish", "disconnect", "resume", "qr", "qr_frame"] as const).map(action => z.object({ action: z.literal(action), attemptId }).strict()),
  z.object({ action: z.literal("input"), attemptId, frameId: z.uuid(), input }).strict(),
]);
const pending = z.object({ state: z.literal("pending"), manualInputAvailable: z.boolean(), identityVerificationAvailable: z.boolean().optional(), identityVerified: z.literal(false).optional() }).strict();
const frame = z.object({
  frameId: z.uuid(), mimeType: z.literal("image/png"), data: z.string().max(1398104),
  width: z.number().int().min(1).max(2048), height: z.number().int().min(1).max(2048),
  expiresAt: z.number().int().positive(), manualInputAvailable: z.boolean(), interaction: browserInteractionSchema.optional(),
}).strict();

export function browserControlResponse(value: unknown, status = 200) {
  return Response.json(value, { status, headers: {
    "Cache-Control": "no-store, private", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Cross-Origin-Resource-Policy": "same-origin", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
  } });
}

export function configuredBrowserRpc(env: Readonly<Record<string, string | undefined>> = process.env) {
  const url = env.BROWSER_RPC_URL, key = env.BROWSER_RPC_KEY;
  if (!url && !key) return undefined;
  if (!url || !key || key === env.TOKEN_ENCRYPTION_KEY) throw new DomainError("Отдельный браузер ещё не настроен.", 503);
  return new DirectBrowserRpcClient({ url, key });
}

export class DirectBrowserControl {
  constructor(private readonly store: DirectBrowserConnections, private readonly rpc?: Pick<DirectBrowserRpcClient, "call">, private readonly identity?: DirectBrowserIdentity) {}

  async state(owner: string) {
    return { configured: Boolean(this.rpc), verificationAvailable: Boolean(this.identity), ...(await this.store.state(owner)) };
  }

  private connected(binding: BrowserRpcBinding) {
    return { attemptId: binding.attemptId, state: "connected" as const, verified: true, manualInputAvailable: false,
      verificationAvailable: true, expiresAt: new Date(binding.expiresAt).toISOString() };
  }

  private async activate(binding: BrowserRpcBinding, flowId: string) {
    const result = await this.rpc!.call(binding, { action: "activate", flowId });
    if (!z.object({ state: z.literal("connected"), identityVerified: z.literal(true) }).strict().safeParse(result).success) {
      throw new DomainError("Браузер не подтвердил готовность. Проверьте подключение.", 502);
    }
    return this.connected(binding);
  }

  private async finish(owner: string, attempt: string) {
    const verified = await this.store.withLiveAttempt(owner, attempt, async binding => {
      const saved = await this.store.readUsableState(owner, attempt);
      return this.identity!.verify(binding, await this.rpc!.call(binding, { action: "finish" }), saved);
    });
    // Do not nest transactions: completion takes the owner lock again and checks the current source.
    if (!verified.alreadyStored) await this.store.completeFromVerifiedBrowser(owner, attempt, verified.proof);
    return this.store.withLiveAttempt(owner, attempt, async binding => {
      const saved = await this.store.readUsableState(owner, attempt);
      if (!saved || this.identity!.restore(saved).flowId !== verified.flowId) throw new DomainError("Сохранённое подтверждение изменилось.", 409);
      return this.activate(binding, verified.flowId);
    });
  }

  async execute(owner: string, value: unknown) {
    const request = directBrowserControlRequest.parse(value);
    if (request.action === "finish") {
      if (this.identity && this.rpc) return this.finish(owner, request.attemptId);
      return this.store.withLiveAttempt(owner, request.attemptId, async () => {
        throw new DomainError("Кабинет браузера пока нельзя достоверно подтвердить. Подключение не завершено.", 409);
      });
    }
    if (request.action === "disconnect") {
      let browserClosed = false;
      try {
        if (this.rpc) await this.store.withLiveAttempt(owner, request.attemptId, async binding => {
          const result = await this.rpc!.call(binding, { action: "disconnect" });
          z.object({ state: z.literal("disconnected") }).strict().parse(result);
          browserClosed = true;
        });
      } catch {
        browserClosed = false;
      }
      const revoked = await this.store.revokeAttempt(owner, request.attemptId);
      return { attemptId: revoked.id, localRevoked: true, browserClosed, verificationAvailable: Boolean(this.identity) };
    }
    if (!this.rpc) throw new DomainError("Отдельный браузер ещё не настроен.", 503);
    if (request.action === "resume") {
      if (!this.identity) throw new DomainError("Восстановление браузера ещё не настроено.", 503);
      return this.store.withLiveAttempt(owner, request.attemptId, async binding => {
        const saved = await this.store.readUsableState(owner, request.attemptId);
        if (!saved) throw new DomainError("Подключите отдельный браузер заново.", 409);
        const restore = this.identity!.restore(saved);
        await this.rpc!.call(binding, { action: "restore", ...restore });
        const verified = await this.identity!.verify(binding, await this.rpc!.call(binding, { action: "finish" }), saved);
        return this.activate(binding, verified.flowId);
      });
    }
    if (request.action === "start") {
      const begun = await this.store.begin(owner, request.attemptId, request.consentVersion);
      if (begun.status !== "pending") throw new DomainError("Эта попытка уже закрыта. Начните новое подключение.", 409);
    }
    return this.store.withLiveAttempt(owner, request.attemptId, async binding => {
      let command: BrowserRpcCommand;
      switch (request.action) {
        case "input": command = { action: "input", frameId: request.frameId, input: request.input }; break;
        case "start": command = { action: "start" }; break;
        case "status": command = { action: "status" }; break;
        case "frame": command = { action: "frame" }; break;
        case "qr": command = { action: "qr" }; break;
        case "qr_frame": command = { action: "qr_frame" }; break;
        default: throw new DomainError("Неизвестное действие браузера.", 400);
      }
      const result = await this.rpc!.call(binding, command);
      if (request.action === "frame" || request.action === "qr_frame") {
        const parsed = frame.safeParse(result);
        if (!parsed.success) throw new DomainError("Снимок браузера не подтверждён. Получите новый снимок.", 502);
        const f = parsed.data, png = Buffer.from(f.data, "base64");
        if (png.length < 24 || png.length > 1024 * 1024 || png.toString("base64") !== f.data
          || !png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          || png.toString("ascii", 12, 16) !== "IHDR" || png.readUInt32BE(16) !== f.width || png.readUInt32BE(20) !== f.height
          || f.expiresAt <= Date.now() || f.expiresAt > Math.min(binding.expiresAt, Date.now() + 60000)) {
          throw new DomainError("Снимок браузера не подтверждён. Получите новый снимок.", 502);
        }
        return { attemptId: binding.attemptId, ...f, verificationAvailable: Boolean(this.identity) };
      }
      if (result.state === "connected" && this.identity) {
        const valid = z.object({ state: z.literal("connected"), manualInputAvailable: z.literal(false),
          identityVerified: z.literal(true), identityVerificationAvailable: z.literal(false) }).strict().safeParse(result);
        if (!valid.success) throw new DomainError("Состояние браузера не подтверждено.", 502);
        this.identity.restore(await this.store.readUsableState(owner, request.attemptId));
        return this.connected(binding);
      }
      const parsed = pending.safeParse(result);
      if (!parsed.success || (!this.identity && parsed.data.identityVerificationAvailable)) throw new DomainError("Состояние браузера не подтверждено. Подключение не завершено.", 502);
      return { attemptId: binding.attemptId, state: parsed.data.state, manualInputAvailable: parsed.data.manualInputAvailable,
        verificationAvailable: Boolean(this.identity), ...(this.identity ? { identityVerificationAvailable: parsed.data.identityVerificationAvailable ?? false } : {}) };
    });
  }
}
