import { z } from "zod";
import { parseDirectJson, stringifyDirectJson } from "./direct-identifiers";

const services = new Set(["campaigns", "adgroups", "ads", "keywords", "clients", "dictionaries", "adimages", "advideos", "creatives", "changes", "retargetinglists", "audiencetargets"]);
const methods = new Set(["get", "add", "update", "suspend", "resume", "moderate", "check", "getGeoRegions"]);
const errorEnvelope = z.object({ error: z.object({ error_code: z.number(), request_id: z.string().optional() }) });

export class DirectError extends Error {
  constructor(message: string, readonly code?: number, readonly requestId?: string) { super(message); this.name = "DirectError"; }
}

export const DIRECT_REPORT_TRANSPORT = Object.freeze({
  version: 1 as const,
  endpoint: "https://api.direct.yandex.com/json/v5/reports" as const,
  headers: Object.freeze({ processingMode: "auto", returnMoneyInMicros: "true", skipReportHeader: "true", skipReportSummary: "true" } as const),
});

export class UnknownMutationError extends DirectError {
  constructor() {
    super("Ответ на изменение не получен. Нужно сверить состояние площадки перед повтором.");
    this.name = "UnknownMutationError";
  }
}

type ClientOptions = { token: string; login?: string; fetcher?: typeof fetch };
export type ReportState = { status: "pending"; retryAfterSeconds: number } | { status: "ready"; tsv: string };

/** No automatic retries for mutations: a dropped reply may have committed remotely. */
export class DirectClient {
  private readonly fetcher: typeof fetch;
  constructor(private readonly options: ClientOptions) {
    if (!options.token || /[\r\n]/.test(options.token)) throw new Error("Нет действующего разрешения Директа");
    if (options.login && !/^[A-Za-z0-9_.@-]+$/.test(options.login)) throw new Error("Некорректный логин кабинета");
    this.fetcher = options.fetcher ?? fetch;
  }

  private headers(): Headers {
    const headers = new Headers({ Authorization: `Bearer ${this.options.token}`, "Accept-Language": "ru", "Content-Type": "application/json; charset=utf-8" });
    if (this.options.login) headers.set("Client-Login", this.options.login);
    return headers;
  }

  async call<T = Record<string, unknown>>(service: string, method: string, params: unknown): Promise<T> {
    if (!services.has(service) || !methods.has(method) || (method === "getGeoRegions" && service !== "dictionaries")) throw new Error("Неподдерживаемая операция Директа");
    // Necessary process-wide stop, independent of the caller. A true flag is not a financial permit.
    if (["resume", "moderate"].includes(method) && process.env.AD_SPENDING_ENABLED !== "true") {
      throw new DirectError("Запуск рекламы выключен. Проверка бюджета и разрешение расходов ещё обязательны.");
    }
    const mutating = !["get", "check", "getGeoRegions"].includes(method);
    let response: Response;
    try {
      response = await this.fetcher(`https://api.direct.yandex.com/json/v501/${service}`, {
        method: "POST", headers: this.headers(), body: stringifyDirectJson({ method, params }),
        signal: AbortSignal.timeout(20000), cache: "no-store", redirect: "error",
      });
    } catch {
      if (mutating) throw new UnknownMutationError();
      throw new DirectError("Не удалось получить ответ Директа");
    }
    if (!response.ok) {
      if (mutating && response.status >= 500) throw new UnknownMutationError();
      throw new DirectError("Директ отклонил запрос", response.status, response.headers.get("RequestId") ?? undefined);
    }
    let raw: unknown;
    try { raw = parseDirectJson(await response.text()); } catch {
      if (mutating) throw new UnknownMutationError();
      throw new DirectError("Директ вернул нечитаемый ответ");
    }
    const failure = errorEnvelope.safeParse(raw);
    if (failure.success) throw new DirectError("Директ отклонил операцию", failure.data.error.error_code, failure.data.error.request_id);
    if (!raw || typeof raw !== "object" || !("result" in raw) || raw.result === null || typeof raw.result !== "object") {
      if (mutating) throw new UnknownMutationError();
      throw new DirectError("В ответе Директа нет результата");
    }
    return raw.result as T;
  }

  async report(params: unknown): Promise<ReportState> {
    const headers = this.headers();
    for (const [key, value] of Object.entries(DIRECT_REPORT_TRANSPORT.headers)) headers.set(key, value);
    let response: Response;
    try {
      response = await this.fetcher(DIRECT_REPORT_TRANSPORT.endpoint, {
        method: "POST", headers, body: JSON.stringify({ params }), signal: AbortSignal.timeout(30000), cache: "no-store", redirect: "error",
      });
    } catch { throw new DirectError("Не удалось получить отчёт Директа"); }
    if (response.status === 201 || response.status === 202) {
      const suggested = Number(response.headers.get("retryIn"));
      return { status: "pending", retryAfterSeconds: Number.isSafeInteger(suggested) && suggested > 0 ? Math.min(suggested, 3600) : 10 };
    }
    if (response.status !== 200) throw new DirectError("Не удалось подготовить отчёт", response.status, response.headers.get("RequestId") ?? undefined);
    return { status: "ready", tsv: await response.text() };
  }
}
