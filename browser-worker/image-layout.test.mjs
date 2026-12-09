import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

test("browser image contains only its direct runtime dependency", async () => {
  const dependencies = await readdir(new URL("../node_modules/", import.meta.url));
  assert.deepEqual(dependencies.sort(), ["playwright-core"]);
  const dependency = JSON.parse(await readFile(new URL("../node_modules/playwright-core/package.json", import.meta.url), "utf8"));
  assert.equal(dependency.version, "1.65.1");
  assert.ok((await readFile(new URL("../node_modules/playwright-core/LICENSE", import.meta.url), "utf8")).includes("Apache License"));
});
