import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { openBrowserMcp } from "./mcp-channel.mjs";

const text = result => result.content.filter(part => part.type === "text").map(part => part.text).join("\n");

test("page actions cannot bypass the origin filter", async t => {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  const context = await browser.newContext();
  let allowedRequests = 0, forbiddenRequests = 0;
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== "https://example.test") forbiddenRequests++;
    else allowedRequests++;
    return route.fulfill({ contentType: "text/html", headers: { "Access-Control-Allow-Origin": "*" }, body: `<!doctype html><h1>Ready</h1>
      <button onclick="fetch('https://foreign.test/data').then(()=>document.querySelector('h1').textContent='Escaped').catch(()=>document.querySelector('h1').textContent='Blocked')">Fetch foreign</button>
      <button onclick="fetch('http://example.test/data').then(()=>document.querySelector('h1').textContent='Escaped').catch(()=>document.querySelector('h1').textContent='Blocked')">Fetch insecure</button>` });
  });
  const channel = await openBrowserMcp(context, { outputDir: await mkdtemp(join(tmpdir(), "shturman-mcp-network-")), allowedOrigins: ["https://example.test"] });
  try {
    for (const label of ["Fetch foreign", "Fetch insecure"]) {
      await t.test(label, async () => {
        const navigation = await channel.call("browser_navigate", { url: "https://example.test/" });
        assert.ok(!navigation.isError, text(navigation));
        const snapshot = text(await channel.call("browser_snapshot", {}));
        const ref = snapshot.match(new RegExp(`button "${label}" \\[ref=(\\w+)\\]`))?.[1];
        assert.ok(ref, snapshot);
        const click = await channel.call("browser_click", { target: ref });
        assert.ok(!click.isError, text(click));
        assert.ok(text(await channel.call("browser_snapshot", {})).includes("Blocked"));
        assert.equal(forbiddenRequests, 0, "forbidden request must be blocked before any underlying handler");
        assert.ok(allowedRequests > 0);
      });
    }
  } finally { await channel.close(); await context.close(); await browser.close(); }
});
