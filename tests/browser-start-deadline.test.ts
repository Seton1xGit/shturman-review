import { randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { BrowserRpcReplayGuard, openBrowserRpcRequest, openBrowserRpcResponse, sealBrowserRpcRequest, sealBrowserRpcResponse, type BrowserRpcBinding } from "../src/server/integrations/browser-rpc-protocol";

const now = 1_800_000_000_000;
const key = randomBytes(32).toString("base64");
const binding: BrowserRpcBinding = { owner: "startup-deadline", attemptId: randomUUID(), connectionId: randomUUID(), connectionVersion: randomUUID(), clientId: "123", login: "fixture", expiresAt: now + 300_000 };

it("keeps a cold browser start and its signed response valid after 30 seconds", () => {
  const request = sealBrowserRpcRequest(binding, { action: "start" }, key, now);
  expect(request.wire.expiresAt).toBe(now + 60_000);
  const opened = openBrowserRpcRequest(request.wire, key, now + 30_000);
  const response = sealBrowserRpcResponse(opened, { ok: true, value: { state: "pending" } }, key, now + 30_001);
  expect(openBrowserRpcResponse(response, key, request, now + 30_002)).toEqual({ ok: true, value: { state: "pending" } });
  expect(() => openBrowserRpcRequest(request.wire, key, now + 60_000)).toThrow();
});

it.each(["status", "frame", "finish", "disconnect"] as const)("keeps %s limited to 20 seconds", action => {
  const request = sealBrowserRpcRequest(binding, { action }, key, now);
  expect(request.wire.expiresAt).toBe(now + 20_000);
  expect(() => openBrowserRpcRequest(request.wire, key, now + 20_000)).toThrow();
});

it("never extends the owner permission and never accepts a repeated start", () => {
  const short = sealBrowserRpcRequest({ ...binding, expiresAt: now + 1000 }, { action: "start" }, key, now);
  expect(short.wire.expiresAt).toBe(now + 1000);
  const request = sealBrowserRpcRequest(binding, { action: "start" }, key, now);
  const guard = new BrowserRpcReplayGuard(key);
  guard.accept(request.wire, now + 30_000);
  expect(() => guard.accept(request.wire, now + 30_001)).toThrow();
});
