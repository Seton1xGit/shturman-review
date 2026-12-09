import { expect, it } from "vitest";
import { formatRubles } from "../src/lib/format-money";

it("отображает бюджет с копейками и без потери точности больших сумм", () => {
  expect(formatRubles("500050")).toBe("5\u00a0000,50 ₽");
  expect(formatRubles("1")).toBe("0,01 ₽");
  expect(formatRubles("0")).toBe("0 ₽");
  expect(formatRubles("12345678901234567").replaceAll("\u00a0", "")).toBe("123456789012345,67 ₽");
});
