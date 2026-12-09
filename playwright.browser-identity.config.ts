import { defineConfig, devices } from "@playwright/test";

const database = process.env.TEST_DATABASE_URL;
if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("A separate browser test database is required");
export default defineConfig({
  testDir: "./tests/browser-identity-ui", workers: 1, fullyParallel: false, timeout: 90000, expect: { timeout: 20000 },
  outputDir: "work/browser-identity-ui-results", reporter: [["json", { outputFile: "work/browser-identity-ui.json" }]],
  use: { baseURL: "http://127.0.0.1:3225", trace: "retain-on-failure" }, projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: { command: "node --import tsx scripts/migrate.ts && node .next/standalone/server.js", url: "http://127.0.0.1:3225/api/health", reuseExistingServer: false, timeout: 60000,
    env: { DIRECT_CONNECTION_MODE: "legacy", HOSTNAME: "127.0.0.1", PORT: "3225", DATABASE_URL: database, APP_URL: "http://127.0.0.1:3225",
      AUTH_SECRET: "browser-identity-ui-fixture-not-production-0000000", TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 104).toString("base64"),
      YANDEX_LOGIN_CLIENT_ID: "fixture", YANDEX_LOGIN_CLIENT_SECRET: "fixture", YANDEX_DIRECT_CLIENT_ID: "a".repeat(32),
      YANDEX_DIRECT_CLIENT_SECRET: "fixture-not-real", BROWSER_RPC_URL: "", BROWSER_RPC_KEY: "", AD_SPENDING_ENABLED: "false" } },
});
