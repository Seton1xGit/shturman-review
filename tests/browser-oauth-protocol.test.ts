import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { openBrowserRpcRequest, sealBrowserRpcRequest, type BrowserRpcBinding, type BrowserRpcCommand } from "../src/server/integrations/browser-rpc-protocol";

const key = Buffer.alloc(32, 103).toString("base64");
const binding = (): BrowserRpcBinding => ({ owner: "fixture-owner", attemptId: randomUUID(), connectionId: randomUUID(), connectionVersion: randomUUID(), clientId: "12345", login: "fixture-owner", expiresAt: Date.now() + 600000 });
it("частное восстановление передаёт профиль только внутри шифрованного тела", () => {
  const command: BrowserRpcCommand = { action: "restore", flowId: randomUUID(), storageState: { cookies: [{ value: "private-fixture-cookie" }], origins: [] } };
  const request = sealBrowserRpcRequest(binding(), command, key);
  expect(JSON.stringify(request.wire)).not.toContain("private-fixture-cookie");
  expect(openBrowserRpcRequest(request.wire, key).command).toEqual(command);
});
it("частная активация связана с номером проверенного потока", () => {
  const command: BrowserRpcCommand = { action: "activate", flowId: randomUUID() };
  expect(openBrowserRpcRequest(sealBrowserRpcRequest(binding(), command, key).wire, key).command).toEqual(command);
});
it.each([
  { command: { action: "activate", flowId: "not-a-uuid" } },
  { command: { action: "restore", flowId: randomUUID(), storageState: { cookies: [], origins: [], accessToken: "not-allowed" } } },
  { command: { action: "restore", flowId: randomUUID(), storageState: { cookies: Array(301).fill({}), origins: [] } } },
  { command: { action: "restore", flowId: randomUUID(), storageState: { cookies: [], origins: Array(101).fill({}) } } },
  { command: { action: "restore", flowId: randomUUID(), storageState: { cookies: [{ value: "x".repeat(1024 * 1024) }], origins: [] } } },
])("не принимает неправильную частную команду", ({ command }) => {
  expect(() => sealBrowserRpcRequest(binding(), command as BrowserRpcCommand, key)).toThrow();
});
