import { afterEach, expect, it, vi } from "vitest";
import { directConnectionMode } from "../src/server/connections/mode";
afterEach(() => vi.unstubAllEnvs());
it.each([undefined, "", "api", "unexpected"])("uses ordinary OAuth for mode %s", value => {
  vi.stubEnv("DIRECT_CONNECTION_MODE", value);
  expect(directConnectionMode()).toBe("api");
});
it("keeps the previous browser interface only when explicitly selected", () => {
  vi.stubEnv("DIRECT_CONNECTION_MODE", "legacy");
  expect(directConnectionMode()).toBe("legacy");
});
