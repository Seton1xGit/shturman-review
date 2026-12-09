import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptToken, encryptToken } from "../src/server/auth/token-crypto";

describe("Защита разрешений доступа", () => {
  const key = randomBytes(32).toString("base64");
  it("восстанавливает значение только с тем же ключом и владельцем", () => {
    const encrypted = encryptToken("private-token", "owner-1", key);
    expect(encrypted).not.toContain("private-token");
    expect(decryptToken(encrypted, "owner-1", key)).toBe("private-token");
    expect(() => decryptToken(encrypted, "owner-2", key)).toThrow();
    expect(() => decryptToken(encrypted, "owner-1", randomBytes(32).toString("base64"))).toThrow();
  });
  it("шифрует одно значение каждый раз по-разному", () => {
    expect(encryptToken("secret", "owner", key)).not.toBe(encryptToken("secret", "owner", key));
  });
  it("отвергает повреждённое сообщение", () => {
    const encrypted = encryptToken("secret", "owner", key);
    const parts = encrypted.split(".");
    parts[2] = Buffer.alloc(16).toString("base64url");
    expect(() => decryptToken(parts.join("."), "owner", key)).toThrow();
    expect(() => decryptToken("garbage", "owner", key)).toThrow();
    expect(() => encryptToken("secret", "owner", "short-key")).toThrow();
  });
});
