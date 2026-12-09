import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { authorizationLink, exchangeCode, newVerifier } from "../src/server/integrations/yandex-oauth";

const config = { clientId: "test-application", clientSecret: "fixture-not-a-real-secret" };
const verifier = "v".repeat(43);
describe("Разрешение Директа через Яндекс", () => {
  it("каждая попытка имеет отдельный непредсказуемый проверочный секрет", () => {
    const first = newVerifier();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newVerifier()).not.toBe(first);
  });
  it("ссылка передаёт отпечаток секрета и только разрешение Директа", () => {
    const url = new URL(authorizationLink(config.clientId, verifier));
    expect(url.origin + url.pathname).toBe("https://oauth.yandex.ru/authorize");
    expect(url.searchParams.get("redirect_uri")).toBe("https://oauth.yandex.ru/verification_code");
    expect(url.searchParams.get("scope")).toBe("direct:api");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(url.searchParams.get("force_confirm")).toBe("yes");
    expect(url.toString()).not.toContain(verifier);
    expect(url.toString()).not.toContain(config.clientSecret);
  });
  it("обмен кода предъявляет секрет попытки только серверу Яндекса", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ token_type: "bearer", access_token: "fixture-access", refresh_token: "fixture-refresh", expires_in: 3600, scope: "direct:api" }));
    const result = await exchangeCode(config, "1234567", verifier, fetcher);
    expect(result).toEqual({ accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresIn: 3600 });
    const call = fetcher.mock.calls[0];
    if (!call) throw new Error("Запрос к Яндексу не выполнен");
    const [url, options] = call;
    expect(url).toBe("https://oauth.yandex.ru/token");
    expect(options?.method).toBe("POST");
    expect(options?.redirect).toBe("error");
    expect(options?.cache).toBe("no-store");
    const body = new URLSearchParams(String(options?.body));
    expect(body.get("code_verifier")).toBe(verifier);
    expect(body.get("code")).toBe("1234567");
    expect(body.get("client_id")).toBe(config.clientId);
    expect(body.get("client_secret")).toBe(config.clientSecret);
  });
  it("не повторяет обмен при потере ответа и не раскрывает код в ошибке", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => { throw new Error("fixture-sensitive-detail"); });
    await expect(exchangeCode(config, "1234567", verifier, fetcher)).rejects.toMatchObject({ status: 502, message: "Ответ Яндекса не получен. Начните подключение заново." });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("истёкший код даёт понятную ошибку без текста ответа Яндекса", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ error: "invalid_grant", error_description: "fixture-sensitive-detail" }, { status: 400 }));
    await expect(exchangeCode(config, "1234567", verifier, fetcher)).rejects.toMatchObject({ status: 400, message: "Код недействителен или уже использован. Начните подключение заново." });
  });
  it.each([
    { token_type: "bearer", access_token: "fixture-access", expires_in: -1 },
    { token_type: "other", access_token: "fixture-access", expires_in: 3600 },
    { token_type: "bearer", access_token: "fixture-access", expires_in: 3600, scope: "login:info" },
    { token_type: "bearer", access_token: "", expires_in: 3600 },
  ])("отказывает повреждённому ответу или разрешению без Директа", async payload => {
    await expect(exchangeCode(config, "1234567", verifier, async () => Response.json(payload))).rejects.toMatchObject({ status: 502 });
  });
  it("не обращается в сеть с пустыми настройками или неверным секретом попытки", async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(exchangeCode({ ...config, clientId: "" }, "1234567", verifier, fetcher)).rejects.toMatchObject({ status: 503 });
    await expect(exchangeCode(config, "1234567", "short", fetcher)).rejects.toMatchObject({ status: 400 });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
