import { describe, expect, it } from "vitest";
import { parseMetrikaLogData } from "../src/server/integrations/metrika-log-data";

const now = new Date("2026-12-02T10:00:00Z"), context = { counterId: 123, day: "2026-11-18", timeZone: "Europe/Moscow", source: "hits" as const };
const hitHeader = ["ym:pv:counterID", "ym:pv:watchID", "ym:pv:visitID", "ym:pv:clientID", "ym:pv:dateTime", "ym:pv:offlineUploadingID", "ym:pv:goalsID"];
const hit = ["123", "18446744073709551615", "9007199254740993", "9007199254740994", "2026-11-18 10:11:12", "9007199254740995", "[12345, 12346]"];
const visitHeader = ["ym:s:counterID", "ym:s:visitID", "ym:s:clientID", "ym:s:dateTime", "ym:s:automaticDirectClickOrder", "ym:s:automaticDirectBannerGroup", "ym:s:automaticDirectClickBanner", "ym:s:goalsID"];
const visit = ["123", "9007199254740993", "9007199254740994", "2026-11-18 10:11:12", "345", "9007199254740996", "9007199254740997", "[]"];
const file = (header = hitHeader, rows = [hit], ending = "\n") => Buffer.from([header.join("\t"), ...rows.map(row => row.join("\t")), ""].join(ending), "utf8");

describe("Разбор фиксированных полей настоящей табличной выгрузки", () => {
  it("читает номера события, визита и загрузки без округления", () => {
    expect(parseMetrikaLogData(file(), context, now)).toEqual(expect.objectContaining({ rowCount: 1, source: "hits", counterId: 123, day: context.day, timeZone: context.timeZone, rows: [{ kind: "hit", counterId: 123, watchId: hit[1], visitId: hit[2], clientId: hit[3], localDateTime: hit[4], offlineUploadId: hit[5], goalIds: ["12345", "12346"] }] }));
  });
  it("сохраняет рекламные номера автоматической модели", () => {
    const result = parseMetrikaLogData(file(visitHeader, [visit]), { ...context, source: "visits" }, now);
    expect(result.rows).toEqual([{ kind: "visit", counterId: 123, visitId: visit[1], clientId: visit[2], localDateTime: visit[3], campaignId: "345", groupId: visit[5], adId: visit[6], goalIds: [] }]);
  });
  it("сопоставляет колонки по заголовкам при другом порядке", () => {
    const first = parseMetrikaLogData(file(), context, now);
    expect(parseMetrikaLogData(file([...hitHeader].reverse(), [[...hit].reverse()]), context, now).rows).toEqual(first.rows);
  });
  it("читает CRLF и внешние кавычки вокруг выбранных простых полей", () => {
    const quote = (row: string[]) => row.map(value => `"${value}"`);
    expect(parseMetrikaLogData(file(quote(hitHeader), [quote(hit)], "\r\n"), context, now).rowCount).toBe(1);
  });
  it("принимает файл без завершающего перевода строки", () => {
    const text = hitHeader.join("\t") + "\n" + hit.join("\t");
    expect(parseMetrikaLogData(Buffer.from(text), context, now).rowCount).toBe(1);
  });
  it("считает явный заголовок без строк пустой выгрузкой", () => {
    expect(parseMetrikaLogData(file(hitHeader, []), context, now)).toEqual(expect.objectContaining({ rows: [], rowCount: 0 }));
  });
  it("не превращает отсутствие идентификаторов в рекламную связь", () => {
    const row = [...hit]; row[2] = "0"; row[3] = ""; row[5] = "0";
    expect(parseMetrikaLogData(file(hitHeader, [row]), context, now).rows).toEqual([expect.objectContaining({ visitId: null, clientId: null, offlineUploadId: null })]);
  });
  it("не превращает органический визит в кампанию", () => {
    const row = [...visit]; row[4] = "0"; row[5] = "0"; row[6] = "";
    expect(parseMetrikaLogData(file(visitHeader, [row]), { ...context, source: "visits" }, now).rows).toEqual([expect.objectContaining({ campaignId: null, groupId: null, adId: null })]);
  });
  it("сохраняет повторные достижения цели внутри визита", () => {
    const row = [...visit]; row[7] = "[12345,12345]";
    expect(parseMetrikaLogData(file(visitHeader, [row]), { ...context, source: "visits" }, now).rows).toEqual([expect.objectContaining({ goalIds: ["12345", "12345"] })]);
  });
  it.each([{ column: 0, value: "124" }, { column: 1, value: "18446744073709551616" }, { column: 1, value: "01" }, { column: 1, value: "0" }, { column: 2, value: "1e16" }, { column: 3, value: "-1" }, { column: 4, value: "2026-11-19 10:11:12" }, { column: 4, value: "2026-11-18 25:00:00" }, { column: 5, value: "some-private-value" }, { column: 6, value: "[4294967296]" }, { column: 6, value: "[0]" }, { column: 6, value: "[1,,2]" }, { column: 6, value: "['1']" }])("отклоняет неподходящее значение колонки $column", ({ column, value }) => {
    const row = [...hit]; row[column] = value;
    expect(() => parseMetrikaLogData(file(hitHeader, [row]), context, now)).toThrow();
  });
  it.each([hitHeader.slice(1), [...hitHeader, "ym:pv:URL"], [...hitHeader.slice(0, -1), hitHeader[0]!], hitHeader.map(value => value === "ym:pv:visitID" ? "ym:s:visitID" : value)].map(header => ({ header })))("отклоняет неполный или чужой набор заголовков", ({ header }) => {
    expect(() => parseMetrikaLogData(file(header), context, now)).toThrow();
  });
  it("не принимает пустой файл вместо подтверждённого пустого результата", () => {
    expect(() => parseMetrikaLogData(new Uint8Array(), context, now)).toThrow();
  });
  it("отклоняет повторный номер события в одной части", () => {
    expect(() => parseMetrikaLogData(file(hitHeader, [hit, [...hit]]), context, now)).toThrow();
  });
  it("отклоняет повторный номер визита в одной части", () => {
    expect(() => parseMetrikaLogData(file(visitHeader, [visit, [...visit]]), { ...context, source: "visits" }, now)).toThrow();
  });
  it.each([hit.slice(1), [...hit, "extra"], [], ["\u0000", ...hit.slice(1)]].map(row => ({ row })))("не пропускает строки неверной формы", ({ row }) => {
    expect(() => parseMetrikaLogData(file(hitHeader, [row]), context, now)).toThrow();
  });
  it("отклоняет неверный UTF-8", () => {
    expect(() => parseMetrikaLogData(new Uint8Array([0xc3, 0x28]), context, now)).toThrow();
  });
  it("ограничивает полный размер части", () => {
    expect(() => parseMetrikaLogData(new Uint8Array(8388609), context, now)).toThrow();
  });
  it("ограничивает длину отдельной строки", () => {
    const row = [...hit]; row[6] = "[" + "1,".repeat(33000) + "1]";
    expect(() => parseMetrikaLogData(file(hitHeader, [row]), context, now)).toThrow();
  });
  it("ограничивает число целей в массиве", () => {
    const row = [...hit]; row[6] = "[" + Array(1001).fill("1").join(",") + "]";
    expect(() => parseMetrikaLogData(file(hitHeader, [row]), context, now)).toThrow();
  });
  it("не включает исходные значения в сообщение об ошибке", () => {
    const row = [...hit]; row[5] = "private-person-data"; let message = "";
    try { parseMetrikaLogData(file(hitHeader, [row]), context, now); } catch (error) { message = String(error); }
    expect(message).not.toBe(""); expect(message).not.toContain("private-person-data");
  });
});
