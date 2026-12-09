import { z } from "zod";

export const campaignControlViewSchema = z.object({ id: z.uuid(), businessId: z.uuid(), campaignId: z.string().regex(/^[1-9]\d*$/),
  kind: z.enum(["moderate", "launch", "increase", "restore", "stop"]),
  state: z.enum(["prepared", "dispatch_possible", "unknown", "pending", "verified", "rejected", "cancelled", "stale"]),
  explanation: z.string().max(2000), message: z.string().max(2000).nullable(), restoreOf: z.uuid().nullable(),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(), canCancel: z.boolean(), canRestore: z.boolean() });
export const campaignControlTargetSchema = z.object({ businessId: z.uuid(), executionId: z.uuid(), campaignId: z.number().int().positive().safe(),
  planId: z.uuid(), channel: z.enum(["search", "network"]), startsOn: z.iso.date(), endsOn: z.iso.date(),
  waiting: z.boolean(), launchConfirmed: z.boolean(), canRequestLaunch: z.boolean(), canRequestStop: z.boolean() });
export const campaignControlDataSchema = z.object({ businessId: z.uuid(), operations: z.array(campaignControlViewSchema).max(100),
  targets: z.array(campaignControlTargetSchema).max(50) });
export type CampaignControlView = z.infer<typeof campaignControlViewSchema>;
export type CampaignControlData = z.infer<typeof campaignControlDataSchema>;
export const campaignControlNames = { moderate: "Проверка объявлений Яндексом", launch: "Запуск рекламы",
  increase: "Увеличение бюджета эффективной рекламы", stop: "Остановка рекламы", restore: "Возврат прежнего лимита" } as const;
export const campaignControlStates = { prepared: "Запрос сохранён", dispatch_possible: "Проверяем результат отправки",
  unknown: "Ответ пока не подтверждён", pending: "Ожидаем подтверждения Яндекса", verified: "Подтверждено в Яндексе",
  rejected: "Яндекс отклонил изменение", cancelled: "Отменено до отправки", stale: "Нужна новая подготовка" } as const;
