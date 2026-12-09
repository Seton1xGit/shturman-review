import { describe, expect, it } from "vitest";
import { responsiveAdRequest } from "../src/server/campaigns/responsive-ad";

const input = { groupId: 123, titles: ["Маникюр и уход за руками", "Салон рядом с вами"], texts: ["Условия и запись на сайте."], href: "https://example.org/booking" };
describe("Комбинаторное объявление для Директа", () => {
  it("передаёт проверенные тексты без выдуманных дополнений", () => {
    expect(responsiveAdRequest(input)).toEqual({ Ads: [{ AdGroupId: 123, ResponsiveAd: { Titles: input.titles, Texts: input.texts, Href: input.href } }] });
  });
  it("принимает максимальное число заголовков и текстов", () => {
    const titles = Array.from({ length: 7 }, (_, i) => `Услуга ${i + 1}`);
    const texts = Array.from({ length: 3 }, (_, i) => `Условия ${i + 1} на сайте.`);
    expect(responsiveAdRequest({ ...input, titles, texts }).Ads[0]?.ResponsiveAd.Titles).toHaveLength(7);
  });
  it.each([
    { titles: [] }, { titles: Array.from({ length: 8 }, (_, i) => `Заголовок ${i}`) },
    { texts: [] }, { texts: Array.from({ length: 4 }, (_, i) => `Текст ${i}`) },
    { titles: ["word ".repeat(12).trim()] }, { titles: ["д".repeat(23)] },
    { texts: ["word ".repeat(18).trim()] }, { texts: ["д".repeat(24)] },
    { titles: ["Одинаково", "Одинаково"] }, { texts: ["Одинаково", "Одинаково"] },
    { titles: ["#ключевая фраза#"] }, { texts: ["<b>Запись</b>"] },
    { href: "javascript:alert(1)" }, { href: "http://localhost/" }, { href: "http://127.0.0.1/" },
    { href: "https://user:secret@example.org" }, { href: "https://example.org/?access_token=private" },
    { groupId: 0 }, { groupId: 1.5 },
  ])("отказывает некорректному материалу до отправки", change => {
    expect(() => responsiveAdRequest({ ...input, ...change })).toThrow();
  });
});
