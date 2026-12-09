import { defineConfig, devices } from "@playwright/test";

const database = process.env.TEST_DATABASE_URL;
if (!database || !new URL(database).pathname.endsWith("_test")) throw new Error("Для проверки форм нужна отдельная тестовая база");

export default defineConfig({
  testDir: "./tests/authenticated",
  fullyParallel: false,
  workers: 1,
  timeout: 60000,
  expect: { timeout: 15000 },
  use: { baseURL: "http://127.0.0.1:3100", trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run build && npm run start -- --port 3100",
    url: "http://127.0.0.1:3100", reuseExistingServer: false, timeout: 120000,
    env: {
      DATABASE_URL: database,
      APP_URL: "http://127.0.0.1:3100",
      AUTH_SECRET: "browser-fixture-secret-not-production-0000000",
      YANDEX_LOGIN_CLIENT_ID: "browser-fixture-no-real-provider",
      YANDEX_LOGIN_CLIENT_SECRET: "browser-fixture-no-real-provider",
      YANDEX_DIRECT_CLIENT_ID: "",
      YANDEX_DIRECT_CLIENT_SECRET: "",
      YANDEX_METRIKA_CLIENT_ID: "",
      YANDEX_METRIKA_CLIENT_SECRET: "",
      AD_SPENDING_ENABLED: "false",
    },
  },
});
