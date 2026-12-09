import { z } from "zod";

export const campaignPreparationSchema = z.object({
  id: z.uuid().nullable(), planId: z.uuid(),
  state: z.enum(["not_started", "queued", "checking", "preparing", "drafts_ready", "attention", "stale", "cancelled"]),
  reason: z.string().min(1).max(500), updatedAt: z.iso.datetime().nullable(),
  progress: z.object({ completed: z.number().int().min(0).max(8), total: z.number().int().min(0).max(8) }).strict(),
  reservedKopecks: z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
  canRetry: z.boolean(), canCancel: z.boolean(), canSpend: z.literal(false),
  blockers: z.array(z.string().min(1).max(500)).max(10),
  paidRequirements: z.array(z.string().min(1).max(500)).max(10),
}).strict().refine(value => value.progress.completed <= value.progress.total, { message: "Неверный прогресс подготовки" })
  .refine(value => /^(0|[1-9][0-9]{0,18})$/.test(value.reservedKopecks) && BigInt(value.reservedKopecks) <= 9223372036854775807n, { message: "Сумма вне допустимых границ" })
  .refine(value => value.state === "not_started"
    ? value.id === null && value.updatedAt === null && !value.canRetry && !value.canCancel
    : value.id !== null && value.updatedAt !== null, { message: "Неверная принадлежность состояния" })
  .refine(value => value.state !== "cancelled" || (!value.canRetry && !value.canCancel), { message: "Отменённая подготовка не возобновляется" })
  .refine(value => value.state !== "stale" || !value.canRetry, { message: "Устаревшие настройки нельзя повторить" })
  .refine(value => value.state !== "drafts_ready" || ([4, 8].includes(value.progress.total) && value.progress.completed === value.progress.total),
    { message: "Не все черновики подтверждены" });

export type CampaignPreparation = z.infer<typeof campaignPreparationSchema>;

export const campaignPreparationLabels: Record<CampaignPreparation["state"], string> = {
  not_started: "Подготовка рекламы", queued: "Задача принята", checking: "Проверяем настройки",
  preparing: "Готовим объявления", drafts_ready: "Черновики готовы", attention: "Нужна проверка",
  stale: "Настройки изменились", cancelled: "Подготовка отменена",
};
