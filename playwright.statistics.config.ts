import { defineConfig, devices } from "@playwright/test";

const database = process.env.TEST_DATABASE_URL;
if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw new Error("Для проверки нужна отдельная тестовая база");

export default defineConfig({
  testDir: "./tests/live-statistics", fullyParallel: false, workers: 1,
  timeout: 90000, expect: { timeout: 20000 },
  use: { baseURL: "http://127.0.0.1:3200", trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run build && npm run start -- --port 3200",
    url: "http://127.0.0.1:3200", reuseExistingServer: false, timeout: 180000,
    env: { DATABASE_URL: database, APP_URL: "http://127.0.0.1:3200", AUTH_SECRET: "statistics-browser-fixture-no-production-0000000",
      YANDEX_LOGIN_CLIENT_ID: "fixture-no-real-provider", YANDEX_LOGIN_CLIENT_SECRET: "fixture-no-real-provider",
      YANDEX_DIRECT_CLIENT_ID: "", YANDEX_DIRECT_CLIENT_SECRET: "", YANDEX_METRIKA_CLIENT_ID: "", YANDEX_METRIKA_CLIENT_SECRET: "", AD_SPENDING_ENABLED: "false" },
  },
});
