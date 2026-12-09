import { isIP } from "node:net";
import { z } from "zod";
import { DomainError } from "../errors";

const inputSchema = z.object({
  groupId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  titles: z.array(z.string().trim().min(1).max(56)).min(1).max(7),
  texts: z.array(z.string().trim().min(1).max(81)).min(1).max(3),
  href: z.string().trim().min(1).max(1024),
});

function checkCopy(values: string[], wordLimit: number) {
  if (new Set(values.map(value => value.toLocaleLowerCase("ru"))).size !== values.length)
    throw new DomainError("Заголовки и тексты не должны повторяться");
  for (const value of values) {
    if (/[\u0000-\u001f\u007f<>#{}]/u.test(value) || value.split(/\s+/u).some(word => [...word].length > wordLimit))
      throw new DomainError("Уберите разметку, шаблоны и слишком длинные слова из объявления");
  }
}

/** Validates supplied copy only; it neither checks website availability nor publishes ads. */
export function responsiveAdRequest(input: { groupId: number; titles: string[]; texts: string[]; href: string }) {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new DomainError("Проверьте группу, длину и количество заголовков и текстов объявления");
  const { groupId, titles, texts, href } = parsed.data;
  checkCopy(titles, 22);
  checkCopy(texts, 23);
  let url: URL;
  try { url = new URL(href); }
  catch { throw new DomainError("Укажите полный адрес сайта"); }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password ||
      !hostname.includes(".") || isIP(hostname) || /\.(localhost|local|internal)\.?$/i.test(hostname) ||
      [...url.searchParams.keys()].some(key => /(^|[_-])(token|password|secret|api[_-]?key)($|[_-])/i.test(key)))
    throw new DomainError("Нужна ссылка на публичный сайт без паролей и секретных ключей");
  return { Ads: [{ AdGroupId: groupId, ResponsiveAd: { Titles: titles, Texts: texts, Href: href } }] };
}
