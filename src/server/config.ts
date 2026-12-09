import { z } from "zod";

const schema = z.object({
  APP_URL: z.url().refine(value => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return !url.username && !url.password && (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)));
  }),
  DATABASE_URL: z.url().refine(value => URL.canParse(value) && ["postgres:", "postgresql:"].includes(new URL(value).protocol)),
  AUTH_SECRET: z.string().min(32),
  YANDEX_LOGIN_CLIENT_ID: z.string().min(1),
  YANDEX_LOGIN_CLIENT_SECRET: z.string().min(1),
});

export function loginConfigured(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return schema.safeParse(env).success;
}

export function authConfiguration() {
  const result = schema.safeParse(process.env);
  if (!result.success) throw new Error("Вход через Яндекс не настроен");
  return result.data;
}
