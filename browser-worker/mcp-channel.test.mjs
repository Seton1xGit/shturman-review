import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { openBrowserMcp } from "./mcp-channel.mjs";

const text = result => result.content.filter(part => part.type === "text").map(part => part.text).join("\n");

test("official MCP uses separate supplied contexts and a bounded command set", async t => {
  assert.notEqual(process.getuid(), 0);
  assert.equal(process.env.AD_SPENDING_ENABLED, "false");
  const packageInfo = JSON.parse(await readFile(new URL("./node_modules/@playwright/mcp/package.json", import.meta.url), "utf8"));
  assert.equal(packageInfo.version, "0.0.86");
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  const channels = [], contexts = [];
  try {
    for (const owner of ["A", "B"]) {
      const context = await browser.newContext(); contexts.push(context);
      await context.route("https://example.test/**", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><title>Owner ${owner}</title><h1>Private fixture ${owner}</h1><button onclick="document.querySelector('h1').textContent='Clicked ${owner}'">Change own page</button>` }));
      const outputDir = await mkdtemp(join(tmpdir(), "shturman-mcp-test-"));
      channels.push(await openBrowserMcp(context, { outputDir, allowedOrigins: ["https://example.test"] }));
    }
    await t.test("actual MCP initialization and tool discovery succeeded", () => {
      for (const channel of channels) {
        assert.ok(channel.tools.includes("browser_navigate"));
        assert.ok(channel.tools.includes("browser_snapshot"));
        assert.ok(channel.tools.includes("browser_click"));
        assert.ok(!channel.tools.includes("browser_run_code"));
        assert.ok(!channel.tools.includes("browser_evaluate"));
        assert.ok(!channel.tools.includes("browser_file_upload"));
      }
    });
    await t.test("real official navigation sees only the supplied context", async () => {
      for (let i = 0; i < channels.length; i++) {
        const result = await channels[i].call("browser_navigate", { url: "https://example.test/" });
        assert.ok(!result.isError, text(result));
        const snapshot = text(await channels[i].call("browser_snapshot", {}));
        assert.ok(snapshot.includes(`Private fixture ${i === 0 ? "A" : "B"}`));
        assert.ok(!snapshot.includes(`Private fixture ${i === 0 ? "B" : "A"}`));
      }
    });
    await t.test("official click changes only its own page", async () => {
      const snapshot = text(await channels[0].call("browser_snapshot", {}));
      const ref = snapshot.match(/button "Change own page" \[ref=(\w+)\]/)?.[1];
      assert.ok(ref, snapshot);
      const result = await channels[0].call("browser_click", { target: ref });
      assert.ok(!result.isError, text(result));
      assert.ok(text(await channels[0].call("browser_snapshot", {})).includes("Clicked A"));
      assert.ok(text(await channels[1].call("browser_snapshot", {})).includes("Private fixture B"));
    });
    await t.test("code execution, uploads and foreign navigation are rejected", async () => {
      for (const name of ["browser_run_code", "browser_evaluate", "browser_file_upload", "browser_storage_state", "not_a_tool"]) {
        await assert.rejects(() => channels[0].call(name, {}), /Команда браузера недоступна/);
      }
      for (const url of ["https://other.test/", "file:///etc/passwd", "javascript:alert(1)", "http://example.test/"]) {
        await assert.rejects(() => channels[0].call("browser_navigate", { url }), /Адрес браузера не разрешён/);
      }
      assert.ok(text(await channels[0].call("browser_snapshot", {})).includes("Clicked A"));
    });
    await t.test("malformed and oversized command arguments are rejected", async () => {
      for (const args of [null, [], "value", { value: "x".repeat(16385) }]) {
        await assert.rejects(() => channels[0].call("browser_click", args), /Неверные параметры команды/);
      }
    });
    await t.test("closing one channel leaves the other usable", async () => {
      await channels[0].close(); await channels[0].close();
      await assert.rejects(() => channels[0].call("browser_snapshot", {}), /Соединение с браузером закрыто/);
      assert.ok(text(await channels[1].call("browser_snapshot", {})).includes("Private fixture B"));
    });
    t.diagnostic(JSON.stringify({ officialMcp: packageInfo.version, browserVersion: browser.version(), actualProviderLogin: false, onlySyntheticFixtures: true }));
  } finally {
    for (const channel of channels) await channel.close();
    for (const context of contexts) await context.close();
    await browser.close();
  }
});
