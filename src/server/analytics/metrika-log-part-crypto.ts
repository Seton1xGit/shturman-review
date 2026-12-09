import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { DomainError } from "../errors";

const maxBytes = 8388608, maxEnvelope = Math.ceil(maxBytes * 4 / 3) + 100;
function parameters(purpose: string, key: string) {
  const raw = Buffer.from(key, "base64");
  if (raw.length !== 32 || raw.toString("base64") !== key) throw new DomainError("Шифрование выгрузок не настроено.", 503);
  if (!purpose.startsWith("metrika-log:part:") || Buffer.byteLength(purpose) > 1024) throw new DomainError("Неверный контекст части выгрузки.", 409);
  return { key: createHmac("sha256", raw).update("metrika-log-part:v1").digest(), aad: Buffer.from("mlog1:" + purpose) };
}
function decode(value: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw Error("Malformed encrypted field");
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) throw Error("Noncanonical encrypted field");
  return bytes;
}
/** Independent binary format for log parts; OAuth token limits remain unchanged. */
export function sealMetrikaLogPart(raw: Uint8Array, purpose: string, key: string): string {
  const config = parameters(purpose, key);
  if (!(raw instanceof Uint8Array) || raw.byteLength < 1 || raw.byteLength > maxBytes) throw new DomainError("Размер части выгрузки недопустим.", 409);
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", config.key, iv);
  cipher.setAAD(config.aad);
  const body = Buffer.concat([cipher.update(raw), cipher.final()]);
  return ["mlog1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}
export function openMetrikaLogPart(envelope: string, purpose: string, key: string): Buffer {
  const config = parameters(purpose, key);
  try {
    if (typeof envelope !== "string" || envelope.length > maxEnvelope) throw Error("Oversized encrypted part");
    const fields = envelope.split(".");
    if (fields.length !== 4 || fields[0] !== "mlog1") throw Error("Unknown encrypted part format");
    const iv = decode(fields[1]!), tag = decode(fields[2]!), body = decode(fields[3]!);
    if (iv.length !== 12 || tag.length !== 16 || body.length < 1 || body.length > maxBytes) throw Error("Malformed encrypted part");
    const decipher = createDecipheriv("aes-256-gcm", config.key, iv);
    decipher.setAAD(config.aad); decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch { throw new DomainError("Сохранённая часть выгрузки не прошла проверку.", 409); }
}
