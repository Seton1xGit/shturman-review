import { defineConfig } from "@playwright/test";
import original from "./playwright.api-connection.config";

const server=original.webServer;
if(!server || Array.isArray(server))throw Error("A single test server is required");

export default defineConfig({...original,testDir:"./tests/experiment-browser-ui",outputDir:"work/experiment-browser-results",
  reporter:[["json",{outputFile:"work/experiment-browser.json"}]],
  webServer:{...server,env:{...server.env,AB_BROWSER_ENABLED:"true"}},
});
