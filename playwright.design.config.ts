import { defineConfig } from "@playwright/test";
import connection from "./playwright.api-connection.config";

export default defineConfig({ ...connection, testDir: "./tests/design-ui", outputDir: "work/design-ui-results",
  reporter: [["json", { outputFile: "work/design-ui.json" }]],
});
