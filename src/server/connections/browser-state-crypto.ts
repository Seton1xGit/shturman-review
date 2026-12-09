import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { DomainError } from "../errors";

export type BrowserStateSource = { owner: string; connectionId: string; connectionVersion: string; attemptId: string };
const sourceSchema = z.object({ owner: z.string().min(1).max(256), connectionId: z.uuid(), connectionVersion: z.uuid(), attemptId: z.uuid() }).strict();
const maxBytes = 1024 * 1024;
const stateSchema = z.object({ cookies: z.array(z.unknown()).max(300), origins: z.array(z.unknown()).max(100) }).passthrough();

function parameters(source: BrowserStateSource, encodedKey: string) {
  const parsed = sourceSchema.safeParse(source);
  if (!parsed.success) throw new DomainError("Неверный источник браузерного подключения.", 409);
  const raw = Buffer.from(encodedKey, "base64");
  if (raw.length !== 32 || raw.toString("base64") !== encodedKey) throw new DomainError("Шифрование браузерного подключения не настроено.", 503);
  const s = parsed.data;
  return {
    key: createHmac("sha256", raw).update("direct-browser-state:v1").digest(),
    aad: Buffer.from(JSON.stringify(["browser1", s.owner, s.connectionId.toLowerCase(), s.connectionVersion.toLowerCase(), s.attemptId.toLowerCase()])),
  };
}

function stateFromText(text: string) {
  try { return stateSchema.parse(JSON.parse(text)); }
  catch { throw new DomainError("Неверный формат браузерного состояния.", 409); }
}

export function sealBrowserState(state: unknown, source: BrowserStateSource, encodedKey: string): string {
  const config = parameters(source, encodedKey);
  let text: string | undefined;
  try { text = JSON.stringify(state); }
  catch { throw new DomainError("Неверный формат браузерного состояния.", 409); }
  if (!text || Buffer.byteLength(text) > maxBytes) throw new DomainError("Размер браузерного состояния недопустим.", 409);
  stateFromText(text);
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", config.key, iv);
  cipher.setAAD(config.aad);
  const encrypted = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return ["browser1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

export function openBrowserState(envelope: string, source: BrowserStateSource, encodedKey: string) {
  const config = parameters(source, encodedKey);
  if (typeof envelope !== "string" || envelope.length > Math.ceil(maxBytes * 4 / 3) + 128) throw new DomainError("Повреждено браузерное состояние.", 409);
  const parts = envelope.split(".");
  if (parts.length !== 4 || parts[0] !== "browser1") throw new DomainError("Повреждено браузерное состояние.", 409);
  const fields = parts.slice(1);
  if (fields.some(value => !/^[A-Za-z0-9_-]+$/.test(value))) throw new DomainError("Повреждено браузерное состояние.", 409);
  const [iv, tag, body] = fields.map(value => Buffer.from(value, "base64url"));
  if (!iv || iv.length !== 12 || !tag || tag.length !== 16 || !body?.length || body.length > maxBytes || fields.some((value, i) => [iv, tag, body][i]!.toString("base64url") !== value)) throw new DomainError("Повреждено браузерное состояние.", 409);
  let text: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", config.key, iv);
    decipher.setAAD(config.aad); decipher.setAuthTag(tag);
    text = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  } catch { throw new DomainError("Браузерное состояние не соответствует подключению.", 409); }
  return stateFromText(text);
}
