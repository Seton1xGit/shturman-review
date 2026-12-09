import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright-core";

test("Linux browser runtime uses the pinned browser and isolated contexts", async t => {
  assert.notEqual(process.getuid(), 0, "Browser must not run as root");
  assert.match(process.versions.node, /^24\./);
  assert.equal(process.env.AD_SPENDING_ENABLED, "false");
  const packageInfo = JSON.parse(await readFile(new URL("../node_modules/playwright-core/package.json", import.meta.url), "utf8"));
  const browsers = JSON.parse(await readFile(new URL("../node_modules/playwright-core/browsers.json", import.meta.url), "utf8"));
  assert.equal(packageInfo.version, "1.65.1");
  const expectedVersion = browsers.browsers.find(b => b.name === "chromium-headless-shell").browserVersion;
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  const contexts = [];
  try {
    assert.equal(browser.version(), expectedVersion);
    const a = await browser.newContext(), b = await browser.newContext();
    contexts.push(a, b);
    for (const context of contexts) await context.route("https://example.test/**", route => route.fulfill({
      status: 200, contentType: "text/html", body: "<!doctype html><title>Fixture</title><h1>Isolated fixture</h1>",
    }));
    await a.addCookies([{ name: "shturman_fake_cookie", value: "fixture_a", url: "https://example.test/", httpOnly: true }]);
    await b.addCookies([{ name: "shturman_fake_cookie", value: "fixture_b", url: "https://example.test/", httpOnly: true }]);
    const pageA = await a.newPage(), pageB = await b.newPage();
    await pageA.goto("https://example.test/"); await pageB.goto("https://example.test/");
    await pageA.evaluate(() => localStorage.setItem("fixture", "a"));
    await pageB.evaluate(() => localStorage.setItem("fixture", "b"));
    await t.test("cookies remain private to each context", async () => {
      assert.equal((await a.cookies("https://example.test/")).find(c => c.name === "shturman_fake_cookie").value, "fixture_a");
      assert.equal((await b.cookies("https://example.test/")).find(c => c.name === "shturman_fake_cookie").value, "fixture_b");
    });
    await t.test("local storage remains private to each context", async () => {
      assert.equal(await pageA.evaluate(() => localStorage.getItem("fixture")), "a");
      assert.equal(await pageB.evaluate(() => localStorage.getItem("fixture")), "b");
    });
    await t.test("only an explicitly supplied state can restore the first context", async () => {
      const state = await a.storageState();
      const restored = await browser.newContext({ storageState: state }); contexts.push(restored);
      await restored.route("https://example.test/**", route => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Restored fixture</title>" }));
      const page = await restored.newPage(); await page.goto("https://example.test/");
      assert.equal((await restored.cookies("https://example.test/")).find(c => c.name === "shturman_fake_cookie").value, "fixture_a");
      assert.equal(await page.evaluate(() => localStorage.getItem("fixture")), "a");
      assert.equal(await pageB.evaluate(() => localStorage.getItem("fixture")), "b");
    });
    await t.test("headless page can produce an owner-view image", async () => {
      const png = await pageA.screenshot(); assert.ok(png.length > 100);
      assert.equal(png.subarray(1, 4).toString(), "PNG");
    });
    const peak = await readFile("/sys/fs/cgroup/memory.peak", "utf8");
    assert.ok(BigInt(peak.trim()) > 0n);
    t.diagnostic(JSON.stringify({ node: process.versions.node, browserVersion: browser.version(), peakMemoryBytes: peak.trim(), sandboxEnabled: true, actualProviderLogin: false, onlySyntheticFixtures: true }));
  } finally {
    for (const context of contexts) await context.close();
    await browser.close();
  }
});
