import { defineConfig, devices } from "@playwright/test";

// Explicit live check: requires a technical business and an already granted real connection in the separate test DB.
export default defineConfig({
  testDir:"./tests/live-metrika",workers:1,fullyParallel:false,timeout:60000,
  expect:{timeout:15000},
  use:{baseURL:"http://127.0.0.1:3111",trace:"off"},
  projects:[{name:"chromium",use:{...devices["Desktop Chrome"]}}],
});
