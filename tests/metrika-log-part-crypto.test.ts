import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { openMetrikaLogPart, sealMetrikaLogPart } from "../src/server/analytics/metrika-log-part-crypto";

const key = Buffer.alloc(32, 45).toString("base64"), purpose = "metrika-log:part:owner:business:export:0";
it("сохраняет все 8 МиБ байтов без усечения и использует разное шифрование повторов", () => {
  const raw = randomBytes(8388608), first = sealMetrikaLogPart(raw, purpose, key), second = sealMetrikaLogPart(raw, purpose, key);
  expect(first).not.toBe(second); expect(Buffer.compare(openMetrikaLogPart(first, purpose, key), raw)).toBe(0);
  expect(first.length).toBeLessThan(16777216);
});
it("не принимает пустую или превышающую предел часть", () => {
  expect(() => sealMetrikaLogPart(new Uint8Array(0), purpose, key)).toThrow();
  expect(() => sealMetrikaLogPart(new Uint8Array(8388609), purpose, key)).toThrow();
});
it("изменённый байт не расшифровывается", () => {
  const value = sealMetrikaLogPart(Buffer.from("private visitor rows"), purpose, key), fields = value.split(".");
  fields[3] = (fields[3]!.startsWith("A") ? "B" : "A") + fields[3]!.slice(1);
  expect(() => openMetrikaLogPart(fields.join("."), purpose, key)).toThrow();
});
it("не переносит часть другому владельцу, снимку, номеру или ключу", () => {
  const value = sealMetrikaLogPart(Buffer.from("private visitor rows"), purpose, key);
  for (const other of ["metrika-log:part:other:business:export:0", "metrika-log:part:owner:business:other:0", "metrika-log:part:owner:business:export:1"]) expect(() => openMetrikaLogPart(value, other, key)).toThrow();
  expect(() => openMetrikaLogPart(value, purpose, Buffer.alloc(32, 46).toString("base64"))).toThrow();
});
it.each(["", "other.a.b.c", "mlog1.a.b.c", "mlog1.!.!.!", "mlog1.a.b.c.extra"])("отвергает повреждённую оболочку %s", value => { expect(() => openMetrikaLogPart(value, purpose, key)).toThrow(); });
