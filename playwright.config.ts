import { defineConfig, devices } from "@playwright/test";

const database=process.env.TEST_DATABASE_URL;
if(!database||!new URL(database).pathname.endsWith("_test")||database===process.env.DATABASE_URL)throw new Error("Для браузерных проверок нужна отдельная тестовая база");

export default defineConfig({
  testDir: "./tests/browser",
  fullyParallel: false,
  use: { baseURL: "http://127.0.0.1:3100", trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: { command: "npm run dev -- --port 3100", url: "http://127.0.0.1:3100", reuseExistingServer: false, timeout: 120000,
    env:{DATABASE_URL:database,APP_URL:"http://127.0.0.1:3100",AUTH_SECRET:"browser-fixture-secret-not-production-0000000",YANDEX_LOGIN_CLIENT_ID:"",YANDEX_LOGIN_CLIENT_SECRET:"",YANDEX_DIRECT_CLIENT_ID:"",YANDEX_DIRECT_CLIENT_SECRET:"",YANDEX_METRIKA_CLIENT_ID:"",YANDEX_METRIKA_CLIENT_SECRET:"",AD_SPENDING_ENABLED:"false"},
  },
});
