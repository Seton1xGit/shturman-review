import { expect, it } from "vitest";
import { parseMetrikaLogData } from "../src/server/integrations/metrika-log-data";

const now = new Date("2026-12-02T10:00:00Z"), context = { counterId: 123, day: "2026-11-18", timeZone: "Europe/Moscow", source: "hits" as const };
const header = "ym:pv:counterID\tym:pv:watchID\tym:pv:visitID\tym:pv:clientID\tym:pv:dateTime\tym:pv:offlineUploadingID\tym:pv:goalsID\n";
const row = (id: number) => `123\t${id}\t0\t0\t2026-11-18 00:00:00\t0\t[]\n`;

it("не создаёт более десяти тысяч объектов строк в одной части", () => {
  const raw = Buffer.from(header + Array.from({ length: 10001 }, (_, i) => row(i + 1)).join(""));
  expect(raw.byteLength).toBeLessThan(8388608);
  expect(() => parseMetrikaLogData(raw, context, now)).toThrow();
});

it("принимает все десять тысяч допустимых строк без усечения", () => {
  const raw = Buffer.from(header + Array.from({ length: 10000 }, (_, i) => row(i + 1)).join(""));
  const result = parseMetrikaLogData(raw, context, now);
  expect(result.rowCount).toBe(10000);
  expect(result.rows.at(-1)).toEqual(expect.objectContaining({ watchId: "10000" }));
});

it.each([{ counterId: 0 }, { counterId: 4294967296 }, { source: "any" }, { timeZone: "Unknown/Zone" }, { day: "2026-12-02" }, { day: "2026-02-30" }, { fields: ["ym:pv:URL"] }])("отклоняет неподходящий контекст %j", extra => {
  expect(() => parseMetrikaLogData(Buffer.from(header + row(1)), { ...context, ...extra }, now)).toThrow();
});
