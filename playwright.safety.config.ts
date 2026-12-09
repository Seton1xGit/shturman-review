import { defineConfig } from "@playwright/test";
import connection from "./playwright.api-connection.config";
export default defineConfig({ ...connection, testDir: "./tests/safety-ui", outputDir: "work/safety-ui-results",
  reporter: [["json", { outputFile: "work/safety-ui.json" }]],
});
