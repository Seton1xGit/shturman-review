import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { BrowserRpcReplayGuard, openBrowserRpcEpoch, openBrowserRpcResponse, sealBrowserRpcEpoch, sealBrowserRpcRequest, sealBrowserRpcResponse } from "../src/server/integrations/browser-rpc-protocol.ts";

const key = Buffer.alloc(32, 81).toString("base64"); // Synthetic fixture, never a service credential.
if (process.argv.includes("fixture-server")) {
  const guard = new BrowserRpcReplayGuard(key); let executions = 0;
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json"); res.setHeader("Cache-Control", "no-store");
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/epoch") { res.end(JSON.stringify(sealBrowserRpcEpoch(url.searchParams.get("challenge"), key))); return; }
      if (req.method !== "POST" || url.pathname !== "/rpc") throw Error("unsupported");
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > 65536) throw Error("limit"); chunks.push(chunk); }
      const request = guard.accept(JSON.parse(Buffer.concat(chunks).toString("utf8"))); executions++;
      res.end(JSON.stringify(sealBrowserRpcResponse(request, { ok: true, value: { executions } }, key)));
    } catch { res.statusCode = 409; res.end(JSON.stringify({ error: "rejected" })); }
  });
  server.listen(0, "127.0.0.1", () => process.send({ port: server.address().port }));
  process.on("SIGTERM", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
} else {
  async function start() {
    const child = fork(fileURLToPath(import.meta.url), ["fixture-server"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(Error("Fixture bootstrap timeout")); }, 10000);
      child.once("message", message => { clearTimeout(timer); resolve(message.port); });
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", code => { clearTimeout(timer); reject(Error("Fixture exited before bootstrap: " + code)); });
    });
    return { child, url: `http://127.0.0.1:${port}` };
  }
  async function stop(child) {
    const done = new Promise(resolve => child.once("exit", resolve)); child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    try { assert.equal(await done, 0); } finally { clearTimeout(timer); }
  }
  async function epoch(url) {
    const challenge = randomUUID(), response = await fetch(url + "/epoch?challenge=" + challenge, { signal: AbortSignal.timeout(5000) });
    return openBrowserRpcEpoch(await response.json(), challenge, key);
  }
  async function send(url, request) { return fetch(url + "/rpc", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request.wire), signal: AbortSignal.timeout(5000) }); }

  test("native Node rejects replay across an actual process restart", async t => {
    assert.notEqual(process.getuid(), 0); assert.match(process.versions.node, /^24\./);
    let running = await start();
    try {
      const binding = { owner: "native-restart-fixture", attemptId: randomUUID(), connectionId: randomUUID(), connectionVersion: randomUUID(), clientId: "12345", login: "fixture-owner", expiresAt: Date.now() + 600000 };
      const firstEpoch = await epoch(running.url), first = sealBrowserRpcRequest(binding, { action: "status" }, key, Date.now(), firstEpoch);
      const accepted = await send(running.url, first); assert.equal(accepted.status, 200);
      assert.deepEqual(openBrowserRpcResponse(await accepted.json(), key, first), { ok: true, value: { executions: 1 } });
      const repeated = await send(running.url, first); assert.equal(repeated.status, 409); await repeated.arrayBuffer();
      await stop(running.child); running = null;
      running = await start(); const secondEpoch = await epoch(running.url); assert.notEqual(secondEpoch, firstEpoch);
      assert.ok(Date.now() < first.wire.expiresAt, "old request must still be within its time limit");
      const old = await send(running.url, first); assert.equal(old.status, 409); await old.arrayBuffer();
      const fresh = sealBrowserRpcRequest(binding, { action: "status" }, key, Date.now(), secondEpoch);
      const response = await send(running.url, fresh); assert.equal(response.status, 200);
      assert.deepEqual(openBrowserRpcResponse(await response.json(), key, fresh), { ok: true, value: { executions: 1 } });
      t.diagnostic(JSON.stringify({ nativeNode: process.version, processRestartProtected: true, tsxUsed: false, actualProviderLogin: false }));
    } finally { if (running) await stop(running.child); }
  });
}
