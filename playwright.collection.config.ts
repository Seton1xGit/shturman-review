import { defineConfig, devices } from "@playwright/test";
const database = process.env.TEST_DATABASE_URL;
if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate test database required");
export default defineConfig({
  testDir: "./tests/live-collection", workers: 1, fullyParallel: false, timeout: 90000, expect: { timeout: 20000 },
  use: { baseURL: "http://127.0.0.1:3216", trace: "retain-on-failure" }, projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: { command: "npm run build && npm run start -- --port 3216", url: "http://127.0.0.1:3216", reuseExistingServer: false, timeout: 180000,
    env: { DATABASE_URL: database, APP_URL: "http://127.0.0.1:3216", AUTH_SECRET: "collection-browser-fixture-not-production-0000000",
      YANDEX_LOGIN_CLIENT_ID: "fixture-no-provider", YANDEX_LOGIN_CLIENT_SECRET: "fixture-no-provider", YANDEX_METRIKA_CLIENT_ID: "fixture-no-provider", YANDEX_METRIKA_CLIENT_SECRET: "fixture-no-provider",
      YANDEX_DIRECT_CLIENT_ID: "", YANDEX_DIRECT_CLIENT_SECRET: "", TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 21).toString("base64"), AD_SPENDING_ENABLED: "false" } },
});
