import { z } from "zod";

export class LedgerRequestError extends Error { constructor(message: string, public readonly status: number) { super(message); } }
export async function ledgerFetch<T>(url: string, schema: z.ZodType<T>, init: RequestInit = {}): Promise<T> {
  const controller = new AbortController(), cancel = () => controller.abort();
  if (init.signal?.aborted) controller.abort();
  init.signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, 30000);
  try {
    const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init, signal: controller.signal });
    const data = await response.json();
    if (!response.ok) throw new LedgerRequestError(typeof data?.message === "string" ? data.message : "Не удалось получить ответ сервиса.", response.status);
    return schema.parse(data);
  } finally { clearTimeout(timer); init.signal?.removeEventListener("abort", cancel); }
}
export const ledgerError = (error: unknown) => error instanceof LedgerRequestError ? error.message : "Ответ не подтверждён. Проверьте соединение и повторите действие.";
export function ledgerScope(businessId: string, testMode: boolean, fields: Record<string, string> = {}) {
  return new URLSearchParams({ businessId, testMode: String(testMode), ...fields }).toString();
}
