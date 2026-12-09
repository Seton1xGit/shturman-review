import { defineConfig } from "@playwright/test";
import connection from "./playwright.api-connection.config";
export default defineConfig({ ...connection, testDir: "./tests/control-ui", outputDir: "work/control-ui-results",
  reporter: [["json", { outputFile: "work/control-ui.json" }]],
});
