import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { collectionEvent, collectionCommand, collectionSourceView } from "../src/lib/lead-collection";

describe("Формат приёма заявок с сайта", () => {
  const event = () => ({ externalId: randomUUID(), occurredAt: "2026-11-29T10:00:00.000Z" });
  it("не принимает владельца, режим, оплату и рекламную кампанию из браузера", () => {
    for (const extra of [{ ownerId: "foreign" }, { testMode: false }, { status: "paid" }, { campaignId: "123" }, { operationId: randomUUID() }]) expect(collectionEvent.safeParse({ ...event(), ...extra }).success).toBe(false);
  });
  it("приводит UUID к единому виду перед защитой от повторов", () => {
    const externalId = randomUUID(); expect(collectionEvent.parse({ ...event(), externalId: externalId.toUpperCase() }).externalId).toBe(externalId);
  });
  it("сохраняет длинный номер как строку и не принимает число", () => {
    expect(collectionEvent.parse({ ...event(), clientId: "18446744073709551615" }).clientId).toBe("18446744073709551615");
    expect(collectionEvent.safeParse({ ...event(), clientId: 123 }).success).toBe(false);
  });
  it("владелец задаёт режим явно, источник выбирается отдельно при отключении", () => {
    expect(collectionCommand.safeParse({ action: "enable", businessId: randomUUID(), operationId: randomUUID(), testMode: true }).success).toBe(true);
    expect(collectionCommand.safeParse({ action: "enable", businessId: randomUUID(), operationId: randomUUID() }).success).toBe(false);
    expect(collectionCommand.safeParse({ action: "disable", businessId: randomUUID(), operationId: randomUUID() }).success).toBe(false);
  });
  it("ответ настройки не раскрывает ключ, контекст или разрешение Метрики", () => {
    const source = { id: randomUUID(), businessId: randomUUID(), testMode: true, origin: "https://salon.example.test", state: "active", createdAt: "2026-11-29T10:00:00.000Z" };
    expect(collectionSourceView.safeParse(source).success).toBe(true);
    expect(collectionSourceView.safeParse({ ...source, token: "private" }).success).toBe(false);
  });
});
