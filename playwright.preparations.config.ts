import { defineConfig, devices } from "@playwright/test";

const database = process.env.TEST_DATABASE_URL;
const external = process.env.PREPARATIONS_TEST_USE_RUNNING_SERVER === "true";
if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate test database required");
export default defineConfig({
  testDir: "./tests/live-preparations", fullyParallel: false, workers: 1,
  timeout: 90000, expect: { timeout: 20000 },
  use: { baseURL: "http://127.0.0.1:3210", trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: external ? undefined : { command: "npm run build && npm run start -- --port 3210", url: "http://127.0.0.1:3210", reuseExistingServer: false, timeout: 180000,
    env: { DATABASE_URL: database, APP_URL: "http://127.0.0.1:3210", AUTH_SECRET: "preparations-browser-fixture-no-production-0000000",
      YANDEX_LOGIN_CLIENT_ID: "fixture-no-real-provider", YANDEX_LOGIN_CLIENT_SECRET: "fixture-no-real-provider",
      YANDEX_DIRECT_CLIENT_ID: "preparation-browser-fixture", YANDEX_DIRECT_CLIENT_SECRET: "fixture-no-real-provider",
      TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), YANDEX_METRIKA_CLIENT_ID: "", YANDEX_METRIKA_CLIENT_SECRET: "", AD_SPENDING_ENABLED: "false" },
  },
});
