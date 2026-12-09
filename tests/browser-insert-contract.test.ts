import { randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { directBrowserControlRequest } from "../src/server/connections/direct-browser-control";
import { openBrowserRpcRequest, sealBrowserRpcRequest, type BrowserRpcCommand } from "../src/server/integrations/browser-rpc-protocol";

it("keeps direct typing encrypted and bound to the exact selected field", () => {
  const now = Date.now(), key = randomBytes(32).toString("base64");
  const binding = { owner: "fixture-owner", attemptId: randomUUID(), connectionId: randomUUID(), connectionVersion: randomUUID(), clientId: "12345", login: "fixture-owner", expiresAt: now + 600000 };
  const input = { kind: "insert" as const, text: "fixture-secret-only", target: "fixture-page:1" };
  const request = directBrowserControlRequest.parse({ action: "input", attemptId: binding.attemptId, frameId: randomUUID(), input });
  expect(request.action).toBe("input");
  if (request.action !== "input") throw Error("Expected input");
  const command: BrowserRpcCommand = { action: "input", frameId: request.frameId, input: request.input };
  const wire = sealBrowserRpcRequest(binding, command, key, now).wire;
  expect(JSON.stringify(wire)).not.toContain(input.text);
  expect(JSON.stringify(wire)).not.toContain(input.target);
  expect(openBrowserRpcRequest(wire, key, now).command).toEqual(command);
});
it.each([{ target: "" }, { target: "x".repeat(161) }, { text: "" }, { text: "x".repeat(4097) }, { target: undefined }, { path: "/tmp/private" }])("rejects malformed or additional insertion parameters %j", invalid => {
  expect(() => directBrowserControlRequest.parse({ action: "input", attemptId: randomUUID(), frameId: randomUUID(), input: { kind: "insert", target: "field", text: "fixture", ...invalid } })).toThrow();
});
