import { describe, expect, it } from "vitest";
import { loginConfigured } from "../src/server/config";

const configured: Record<string, string> = {
  APP_URL: "https://ads.example.test",
  DATABASE_URL: "postgresql://test:test@127.0.0.1:5432/test",
  AUTH_SECRET: "test-secret-for-unit-test-only-0000",
  YANDEX_LOGIN_CLIENT_ID: "unit-test-client",
  YANDEX_LOGIN_CLIENT_SECRET: "unit-test-secret",
};

describe("Готовность безопасного входа", () => {
  it("не включает вход без настроек", () => expect(loginConfigured({})).toBe(false));
  it("принимает полные настройки с защищённым внешним адресом", () => expect(loginConfigured(configured)).toBe(true));
  it("разрешает локальный адрес для разработки", () => expect(loginConfigured({ ...configured, APP_URL: "http://127.0.0.1:3100" })).toBe(true));
  it("не предлагает вход через незащищённый внешний адрес", () => expect(loginConfigured({ ...configured, APP_URL: "http://ads.example.test" })).toBe(false));
  it("не принимает строку без действительного адреса базы", () => expect(loginConfigured({ ...configured, DATABASE_URL: "postgres-garbage" })).toBe(false));
});
