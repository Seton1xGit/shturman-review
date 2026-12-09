import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { DirectBrowserRpcClient } from "../shared/rpc-client.mjs";
import { BrowserRpcReplayGuard, sealBrowserRpcEpoch, sealBrowserRpcResponse } from "../src/server/integrations/browser-rpc-protocol.ts";

test("compiled application client interoperates with the native worker protocol", async t => {
  assert.notEqual(process.getuid(), 0);
  const key = Buffer.alloc(32, 81).toString("base64"), epoch = randomUUID(), guard = new BrowserRpcReplayGuard(key, 10, epoch), calls = [];
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    try {
      const url = new URL(req.url, "http://127.0.0.1"); calls.push(req.method + " " + url.pathname);
      if (url.pathname === "/epoch") { res.end(JSON.stringify(sealBrowserRpcEpoch(url.searchParams.get("challenge"), key, Date.now(), epoch))); return; }
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const encoded = Buffer.concat(chunks).toString("utf8"); assert.ok(!encoded.includes("native-http-owner"));
      const request = guard.accept(JSON.parse(encoded));
      res.end(JSON.stringify(sealBrowserRpcResponse(request, { ok: true, value: { state: "pending", action: request.command.action } }, key)));
    } catch { res.statusCode = 409; res.end(JSON.stringify({ error: "rejected" })); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const client = new DirectBrowserRpcClient({ url: `http://127.0.0.1:${server.address().port}`, key });
    const binding = { owner: "native-http-owner", attemptId: randomUUID(), connectionId: randomUUID(), connectionVersion: randomUUID(), clientId: "12345", login: "fixture-owner", expiresAt: Date.now() + 600000 };
    assert.deepEqual(await client.call(binding, { action: "status" }), { state: "pending", action: "status" });
    assert.deepEqual(calls, ["GET /epoch", "POST /rpc"]);
    t.diagnostic(JSON.stringify({ nativeNode: process.version, actualHttp: true, actualProviderLogin: false }));
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
