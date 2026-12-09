import { defineConfig, devices } from "@playwright/test";
const database = process.env.TEST_DATABASE_URL;
if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("A separate browser test database is required");
export default defineConfig({
  testDir: "./tests/api-connection-ui", workers: 1, fullyParallel: false, timeout: 60000, expect: { timeout: 15000 },
  outputDir: "work/api-connection-ui-results", reporter: [["json", { outputFile: "work/api-connection-ui.json" }]],
  use: { baseURL: "http://127.0.0.1:3232", trace: "retain-on-failure" }, projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: { command: "node --import tsx scripts/migrate.ts && node .next/standalone/server.js", url: "http://127.0.0.1:3232/api/health", reuseExistingServer: false, timeout: 60000,
    env: { DIRECT_CONNECTION_MODE: "api", HOSTNAME: "127.0.0.1", PORT: "3232", DATABASE_URL: database, APP_URL: "http://127.0.0.1:3232",
      AUTH_SECRET: "api-connection-ui-fixture-not-production-0000000", TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 104).toString("base64"),
      YANDEX_LOGIN_CLIENT_ID: "fixture", YANDEX_LOGIN_CLIENT_SECRET: "fixture", YANDEX_DIRECT_CLIENT_ID: "a".repeat(32),
      YANDEX_DIRECT_CLIENT_SECRET: "fixture-not-real", BROWSER_RPC_URL: "", BROWSER_RPC_KEY: "", BROWSER_DESKTOP_ENABLED: "false", AD_SPENDING_ENABLED: "false" } },
});
