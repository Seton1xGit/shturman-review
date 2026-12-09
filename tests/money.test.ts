import { describe, expect, it } from "vitest";
import { grossAmount, parseRubles, planIncrease, toDirectMicros } from "../src/server/budgeting/money";

describe("Деньги и пределы расходов", () => {
  it("переводит рубли в копейки без округления дробей", () => {
    expect(parseRubles("123456789012345.67")).toBe(12345678901234567n);
    expect(parseRubles("0,01")).toBe(1n);
    expect(parseRubles("100")).toBe(10000n);
  });
  it.each(["-1", "1.999", "1e6", "NaN", "", " 1", "1 000", "01", "Infinity"])("отвергает неверную сумму %s", value => {
    expect(() => parseRubles(value)).toThrow();
  });
  it("резервирует начисления с округлением вверх", () => {
    expect(grossAmount(1n, 2000)).toBe(2n);
    expect(grossAmount(10000n, 2000)).toBe(12000n);
    expect(grossAmount(10000n, 0)).toBe(10000n);
    expect(() => grossAmount(100n, -1)).toThrow();
  });
  it("переводит копейки в миллионные доли валюты площадки без потери точности", () => {
    expect(toDirectMicros(123n)).toBe(1230000n);
    expect(() => toDirectMicros(-1n)).toThrow();
  });
  it("разрешает увеличение только из свободного резерва", () => {
    expect(planIncrease({ limit: 10000n, reserved: 7000n, settled: 1000n }, 2000n)).toBe(9000n);
    expect(() => planIncrease({ limit: 10000n, reserved: 7000n, settled: 1000n }, 2001n)).toThrow();
    expect(() => planIncrease({ limit: 10000n, reserved: 7000n, settled: 1000n }, -100n)).toThrow();
  });
  it("не принимает уже противоречивый денежный журнал", () => {
    expect(() => planIncrease({ limit: 100n, reserved: 101n, settled: 0n }, 0n)).toThrow();
    expect(() => planIncrease({ limit: 100n, reserved: -1n, settled: 0n }, 1n)).toThrow();
  });
});
