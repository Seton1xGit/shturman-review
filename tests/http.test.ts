import { describe, expect, it } from "vitest";
import { assertSameOrigin, readJson } from "../src/server/http";

describe("Защита форм", () => {
  it("не принимает изменение с другого сайта или без источника", () => {
    expect(() => assertSameOrigin(new Request("https://ads.example.test", { headers: { origin: "https://evil.example.test" } }), "https://ads.example.test")).toThrow();
    expect(() => assertSameOrigin(new Request("https://ads.example.test"), "https://ads.example.test")).toThrow();
    expect(() => assertSameOrigin(new Request("https://ads.example.test", { headers: { origin: "https://ads.example.test" } }), "https://ads.example.test")).not.toThrow();
  });
  it("принимает корректные данные формы", async () => {
    const request = new Request("https://ads.example.test", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"name":"Салон"}' });
    expect(await readJson(request)).toEqual({ name: "Салон" });
  });
  it("отвергает неверный формат и слишком большое тело запроса", async () => {
    const create = (body: string, type = "application/json") => new Request("https://ads.example.test", { method: "POST", headers: { "Content-Type": type }, body });
    await expect(readJson(create("broken"))).rejects.toThrow();
    await expect(readJson(create("{}", "text/plain"))).rejects.toMatchObject({ status: 415 });
    await expect(readJson(create('"' + "x".repeat(20000) + '"'))).rejects.toMatchObject({ status: 413 });
  });
});
