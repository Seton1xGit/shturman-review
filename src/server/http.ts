import { z } from "zod";
import { getAuth } from "./auth";
import { loginConfigured } from "./config";
import { DomainError } from "./errors";

export function assertSameOrigin(request: Request, appUrl = process.env.APP_URL) {
  const origin = request.headers.get("origin");
  if (!appUrl || !origin || origin !== new URL(appUrl).origin) throw new DomainError("Запрос отправлен с другого сайта", 403);
}

export async function requestOwner(request: Request, mutation = false): Promise<string> {
  if (mutation) assertSameOrigin(request);
  if (!loginConfigured()) throw new DomainError("Вход временно недоступен", 503);
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) throw new DomainError("Войдите через Яндекс", 401);
  return session.user.id;
}

export async function readJson(request: Request): Promise<unknown> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) throw new DomainError("Ожидаются данные формы", 415);
  const reader = request.body?.getReader();
  if (!reader) throw new DomainError("Форма не заполнена");
  const parts: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 16384) { await reader.cancel(); throw new DomainError("Слишком большой объём данных", 413); }
    parts.push(value);
  }
  try { return JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { throw new DomainError("Не удалось прочитать данные формы"); }
}

export function errorResponse(error: unknown): Response {
  const message = error instanceof DomainError ? error.message : error instanceof z.ZodError ? "Проверьте заполнение всех полей" : "Не удалось сохранить изменения. Попробуйте позже.";
  const status = error instanceof DomainError ? error.status : error instanceof z.ZodError ? 400 : 500;
  return Response.json({ message }, { status, headers: { "Cache-Control": "no-store" } });
}
