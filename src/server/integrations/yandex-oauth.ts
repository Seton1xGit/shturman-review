import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { DomainError } from "../errors";

const verifierSchema = z.string().regex(/^[A-Za-z0-9_-]{43,128}$/);
const configSchema = z.object({ clientId: z.string().trim().min(1).max(255), clientSecret: z.string().min(1).max(2048) });
const tokenSchema = z.object({
  token_type: z.literal("bearer"),
  access_token: z.string().min(1).max(16384).regex(/^\S+$/),
  refresh_token: z.string().min(1).max(16384).optional(),
  expires_in: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  scope: z.string().optional(),
});
export type OAuthConfiguration = { clientId: string; clientSecret: string };
export type OAuthTokens = { accessToken: string; refreshToken?: string; expiresIn: number };

export function newVerifier(): string { return randomBytes(32).toString("base64url"); }

type Service = "direct" | "metrika";
const requestedScopes = { direct: ["direct:api"], metrika: ["metrika:read", "metrika:write"] } as const;

export function authorizationLink(clientId: string, verifier: string, service: Service = "direct"): string {
  if (!clientId.trim()) throw new DomainError(service === "direct" ? "Подключение Директа ещё не настроено" : "Подключение Метрики ещё не настроено", 503);
  if (!verifierSchema.safeParse(verifier).success) throw new DomainError("Начните подключение заново.", 400);
  const url = new URL("https://oauth.yandex.ru/authorize");
  url.search = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "https://oauth.yandex.ru/verification_code", scope: requestedScopes[service].join(" "), force_confirm: "yes", code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url") }).toString();
  return url.toString();
}

/** One exchange only: after a dropped reply the code may already be consumed. */
export async function exchangeCode(config: OAuthConfiguration, code: string, verifier: string, fetcher: typeof fetch = fetch, service: Service = "direct"): Promise<OAuthTokens> {
  if (!configSchema.safeParse(config).success) throw new DomainError(service === "direct" ? "Подключение Директа ещё не настроено" : "Подключение Метрики ещё не настроено", 503);
  if (!verifierSchema.safeParse(verifier).success || !/^[A-Za-z0-9_-]{4,512}$/.test(code)) throw new DomainError("Проверьте код или начните подключение заново.", 400);
  let response: Response;
  try {
    response = await fetcher("https://oauth.yandex.ru/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: config.clientId, client_secret: config.clientSecret, code_verifier: verifier }).toString(), signal: AbortSignal.timeout(15000), redirect: "error", cache: "no-store" });
  } catch { throw new DomainError("Ответ Яндекса не получен. Начните подключение заново.", 502); }
  let raw: unknown;
  try { raw = await response.json(); } catch { throw new DomainError("Яндекс вернул нечитаемый ответ. Начните подключение заново.", 502); }
  if (!response.ok) {
    const error = z.object({ error: z.string() }).safeParse(raw);
    if (error.success && error.data.error === "invalid_grant") throw new DomainError("Код недействителен или уже использован. Начните подключение заново.", 400);
    if (error.success && ["invalid_client", "unauthorized_client"].includes(error.data.error)) throw new DomainError("Яндекс не разрешил подключение приложения. Требуется проверка настроек и заявки.", 503);
    throw new DomainError("Яндекс отклонил подключение. Начните подключение заново.", 502);
  }
  const parsed = tokenSchema.safeParse(raw);
  if (!parsed.success || (parsed.data.scope !== undefined && !requestedScopes[service].every(scope => parsed.data.scope!.split(/\s+/).includes(scope)))) throw new DomainError(service === "direct" ? "Яндекс не подтвердил разрешение Директа. Начните подключение заново." : "Яндекс не подтвердил разрешения Метрики. Начните подключение заново.", 502);
  return { accessToken: parsed.data.access_token, refreshToken: parsed.data.refresh_token, expiresIn: parsed.data.expires_in };
}
