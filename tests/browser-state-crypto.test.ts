import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openBrowserState, sealBrowserState, type BrowserStateSource } from "../src/server/connections/browser-state-crypto";

const key = Buffer.alloc(32, 71).toString("base64");
const source: BrowserStateSource = { owner: "browser-crypto-fixture", connectionId: randomUUID(), connectionVersion: randomUUID(), attemptId: randomUUID() };
const state = { cookies: [{ name: "fake", value: "synthetic_browser_secret" }], origins: [{ origin: "https://example.test", localStorage: [{ name: "fixture", value: "только тест" }], indexedDB: [{ name: "fixture-db", version: 1, stores: [] }] }] };

describe("Полное зашифрованное состояние браузера", () => {
  it("сохраняет весь JSON, включая дополнительные поля, без открытых значений", () => {
    const sealed = sealBrowserState(state, source, key);
    expect(sealed).not.toContain("synthetic_browser_secret");
    expect(openBrowserState(sealed, source, key)).toEqual(state);
  });
  it("поддерживает состояние значительно больше предела обычного токена и Unicode", () => {
    const large = { ...state, cookies: [{ name: "large", value: "Ж🌿".repeat(30000) }] };
    expect(Buffer.byteLength(JSON.stringify(large))).toBeGreaterThan(16384);
    expect(openBrowserState(sealBrowserState(large, source, key), source, key)).toEqual(large);
  });
  it("каждый раз использует новое шифрование", () => {
    expect(sealBrowserState(state, source, key)).not.toBe(sealBrowserState(state, source, key));
  });
  it("одинаковые UUID с другим регистром обозначают тот же источник", () => {
    const upper = { ...source, connectionId: source.connectionId.toUpperCase(), connectionVersion: source.connectionVersion.toUpperCase(), attemptId: source.attemptId.toUpperCase() };
    expect(openBrowserState(sealBrowserState(state, source, key), upper, key)).toEqual(state);
  });
  it.each(["owner", "connectionId", "connectionVersion", "attemptId"] as const)("не принимает другой %s", field => {
    expect(() => openBrowserState(sealBrowserState(state, source, key), { ...source, [field]: randomUUID() }, key)).toThrow();
  });
  it("не принимает другой ключ", () => {
    expect(() => openBrowserState(sealBrowserState(state, source, key), source, Buffer.alloc(32, 72).toString("base64"))).toThrow();
  });
  it.each([1, 2, 3])("не принимает порчу поля шифрования %s", index => {
    const parts = sealBrowserState(state, source, key).split(".");
    parts[index] = (parts[index]![0] === "A" ? "B" : "A") + parts[index]!.slice(1);
    expect(() => openBrowserState(parts.join("."), source, key)).toThrow();
  });
  it.each(["", "v1.a.b.c", "browser1.a.b.c.extra", "browser1.!.b.c"])("не принимает повреждённый формат %s", envelope => {
    expect(() => openBrowserState(envelope, source, key)).toThrow();
  });
  it.each([{ value: null }, { value: [] }, { value: {} }, { value: { cookies: [] } }, { value: { cookies: "wrong", origins: [] } }])("не принимает неверную структуру $value", ({ value }) => {
    expect(() => sealBrowserState(value, source, key)).toThrow();
  });
  it("не обрезает состояние больше одного МиБ", () => {
    expect(() => sealBrowserState({ cookies: [], origins: [], oversized: "x".repeat(1024 * 1024) }, source, key)).toThrow();
  });
  it.each(["", "not-base64", Buffer.alloc(31).toString("base64"), Buffer.alloc(33).toString("base64")])("не принимает неверный ключ %s", invalid => {
    expect(() => sealBrowserState(state, source, invalid)).toThrow();
  });
  it("не принимает повреждённое назначение", () => {
    expect(() => sealBrowserState(state, { ...source, attemptId: "not-an-id" }, key)).toThrow();
  });
});
