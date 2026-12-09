import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { openBrowserMcp } from "./mcp-channel.mjs";

test("channel rejects shared contexts, filesystem arguments and concurrent actions", async t => {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  const context = await browser.newContext();
  await context.route("https://example.test/**", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Security fixture</title><h1>Own page</h1>" }));
  const options = { outputDir: await mkdtemp(join(tmpdir(), "shturman-mcp-security-")), allowedOrigins: ["https://example.test"] };
  const channel = await openBrowserMcp(context, options);
  try {
    await channel.call("browser_navigate", { url: "https://example.test/" });
    await t.test("a context cannot belong to two channels", async () => {
      await assert.rejects(() => openBrowserMcp(context, options), /Нужен отдельный браузерный контекст/);
    });
    await t.test("caller cannot select a file path for snapshots or images", async () => {
      for (const name of ["browser_snapshot", "browser_take_screenshot"]) {
        for (const args of [{ filename: "../../tmp/foreign.png" }, { path: "/tmp/foreign.png" }]) {
          await assert.rejects(() => channel.call(name, args), /Неверные параметры команды/);
        }
      }
    });
    await t.test("another action cannot overtake the current action", async () => {
      const current = channel.call("browser_snapshot", {});
      try { await assert.rejects(() => channel.call("browser_snapshot", {}), /Браузер занят/); }
      finally { await current; }
    });
    await t.test("close also destroys the dedicated context", async () => {
      await channel.close();
      await assert.rejects(() => context.newPage(), /closed/);
    });
  } finally {
    await channel.close(); await context.close(); await browser.close();
  }
});
