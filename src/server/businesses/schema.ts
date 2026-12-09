import { z } from "zod";

export const businessInput = z.object({
  id: z.uuid(),
  name: z.string().trim().min(2).max(120),
  services: z.string().trim().min(5).max(2000),
  city: z.string().trim().min(2).max(120),
  website: z.url().max(2048).refine(value => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  }),
  offer: z.string().trim().min(5).max(2000),
});

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});

export const budgetInput = z.object({
  id: z.uuid(), amountRubles: z.string().max(25), startsOn: date, endsOn: date,
}).refine(value => {
  const days = (Date.parse(value.endsOn) - Date.parse(value.startsOn)) / 86400000;
  return days >= 0 && days < 90;
}, { message: "Укажите период от 1 до 90 дней" });

export type BusinessInput = z.infer<typeof businessInput>;
export type BudgetInput = z.infer<typeof budgetInput>;
