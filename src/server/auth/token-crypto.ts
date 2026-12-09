import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

function decodeKey(encoded: string): Buffer {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) throw new Error("Неверный ключ шифрования");
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32) throw new Error("Ключ шифрования должен содержать 32 байта");
  return key;
}

export function encryptToken(token: string, owner: string, encodedKey: string): string {
  if (!token || token.length > 16384 || !owner) throw new Error("Неверные параметры шифрования");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", decodeKey(encodedKey), iv);
  cipher.setAAD(Buffer.from(`shturman:v1:${owner}`, "utf8"));
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

export function decryptToken(envelope: string, owner: string, encodedKey: string): string {
  const parts = envelope.split(".");
  if (parts.length !== 4 || parts[0] !== "v1" || !owner || envelope.length > 24000) throw new Error("Повреждённые данные доступа");
  const fields = parts.slice(1);
  if (fields.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error("Повреждённые данные доступа");
  const [iv, tag, ciphertext] = fields.map(part => Buffer.from(part, "base64url"));
  if (!iv || iv.length !== 12 || !tag || tag.length !== 16 || !ciphertext?.length) throw new Error("Повреждённые данные доступа");
  const decipher = createDecipheriv("aes-256-gcm", decodeKey(encodedKey), iv);
  decipher.setAAD(Buffer.from(`shturman:v1:${owner}`, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
