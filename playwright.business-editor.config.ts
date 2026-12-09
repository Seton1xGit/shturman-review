import { defineConfig } from "@playwright/test";
import connection from "./playwright.api-connection.config";
export default defineConfig({ ...connection, testDir: "./tests/business-editor-ui", outputDir: "work/business-editor-ui-results",
  reporter: [["json", { outputFile: "work/business-editor-ui.json" }]],
});
