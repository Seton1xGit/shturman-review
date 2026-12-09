import { defineConfig,devices } from "@playwright/test";
export default defineConfig({
  testDir:"./tests/attribution-status-browser",workers:1,fullyParallel:false,timeout:240000,expect:{timeout:20000},
  use:{baseURL:"http://127.0.0.1:3223",trace:"retain-on-failure"},projects:[{name:"chromium",use:{...devices["Desktop Chrome"]}}],
  webServer:{command:"npm run dev -- --port 3223",url:"http://127.0.0.1:3223",reuseExistingServer:false,timeout:180000,
    env:{DATABASE_URL:process.env.TEST_DATABASE_URL??"",APP_URL:"http://127.0.0.1:3223",AUTH_SECRET:"collection-browser-fixture-not-production-0000000",
      YANDEX_LOGIN_CLIENT_ID:"fixture-no-provider",YANDEX_LOGIN_CLIENT_SECRET:"fixture-no-provider",YANDEX_METRIKA_CLIENT_ID:"fixture-no-provider",YANDEX_METRIKA_CLIENT_SECRET:"fixture-no-provider",
      YANDEX_DIRECT_CLIENT_ID:"",YANDEX_DIRECT_CLIENT_SECRET:"",TOKEN_ENCRYPTION_KEY:Buffer.alloc(32,21).toString("base64"),AD_SPENDING_ENABLED:"false"}},
});
