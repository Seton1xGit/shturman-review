import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { campaignPreparationSchema, campaignPreparationLabels } from "../src/lib/campaign-preparation";

const valid = () => ({
  id: randomUUID(), planId: randomUUID(), state: "queued", reason: "Задача сохранена. Показы ещё не запущены.",
  updatedAt: "2026-11-30T16:00:00.000Z", progress: { completed: 0, total: 8 }, reservedKopecks: "1000000",
  canRetry: false, canCancel: true, canSpend: false, blockers: [], paidRequirements: ["Подтвердить условия оплаты."],
});

describe("Публичный формат подготовки", () => {
  it("принимает только ограниченный ответ с запретом расходов", () => {
    const value = valid(); expect(campaignPreparationSchema.parse(value)).toEqual(value);
    expect(Object.keys(campaignPreparationLabels)).toHaveLength(8);
  });
  it.each([
    { canSpend: true }, { snapshot: {} }, { executionId: randomUUID() }, { sourceHash: "private" },
    { progress: { completed: 1, total: 0 } }, { progress: { completed: 9, total: 9 } },
    { reservedKopecks: "-1" }, { reservedKopecks: "1.5" }, { reservedKopecks: "01" },
    { updatedAt: "yesterday" }, { state: "running_ads" }, { reason: "" },
    { blockers: Array(11).fill("Ошибка") },
  ])("отвергает недопустимые поля и значения %#", patch => {
    expect(campaignPreparationSchema.safeParse({ ...valid(), ...patch }).success).toBe(false);
  });
  it.each([
    { state: "drafts_ready", progress: { completed: 7, total: 8 } },
    { state: "cancelled", canRetry: true }, { state: "cancelled", canCancel: true },
    { state: "stale", canRetry: true }, { id: null }, { updatedAt: null },
    { state: "not_started" }, { reservedKopecks: "9223372036854775808" },
  ])("не принимает противоречивое состояние %#", patch => {
    expect(campaignPreparationSchema.safeParse({ ...valid(), ...patch }).success).toBe(false);
  });
  it("отдельно принимает начальное состояние и полностью проверенные черновики", () => {
    expect(campaignPreparationSchema.safeParse({ ...valid(), id: null, updatedAt: null, state: "not_started", canCancel: false, reservedKopecks: "0" }).success).toBe(true);
    expect(campaignPreparationSchema.safeParse({ ...valid(), state: "drafts_ready", progress: { completed: 4, total: 4 } }).success).toBe(true);
  });
});
