import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { customerProjectionStatus, customerProjectionStatusQuery, describeProjectionStatus } from "../src/lib/customer-projection-status";

const value = () => ({ businessId: randomUUID(), personId: randomUUID(), testMode: false, state: "waiting" as const, reason: null, uploadedBefore: false, updatedAt: null, needsAttention: false, attribution: "unknown" as const });
it("строго принимает только известные поля и не разрешает заявить рекламную связь", () => {
  expect(customerProjectionStatus.parse(value())).toEqual(expect.objectContaining({ attribution: "unknown" }));
  for (const patch of [{ attribution: "confirmed" }, { state: "anything" }, { reason: "anything" }, { token: "secret" }, { updatedAt: "yesterday" }, { needsAttention: "false" }]) expect(customerProjectionStatus.safeParse({ ...value(), ...patch }).success).toBe(false);
});
it("параметры не принимают владельца, повторы или неявный режим", () => {
  const input = new URLSearchParams({ businessId: randomUUID(), personId: randomUUID(), testMode: "false" }); expect(customerProjectionStatusQuery(input).testMode).toBe(false);
  for (const suffix of ["&owner=other", "&testMode=true", "&limit=1"]) expect(() => customerProjectionStatusQuery(new URLSearchParams(input + suffix))).toThrow();
  input.set("testMode", "yes"); expect(() => customerProjectionStatusQuery(input)).toThrow();
});
it("текст принятой загрузки явно сохраняет неизвестную рекламную связь", () => {
  expect(describeProjectionStatus({ ...value(), state: "uploaded", uploadedBefore: true })).toContain("Метрика приняла загрузку оплаты");
  expect(describeProjectionStatus({ ...value(), state: "uploaded", uploadedBefore: true })).toContain("Связь с рекламой ещё не подтверждена");
});
it("неизвестная отправка и отсутствующая история имеют разные объяснения", () => {
  expect(describeProjectionStatus({ ...value(), state: "unknown" })).toContain("Повторно её не отправляем");
  expect(describeProjectionStatus({ ...value(), state: "inactive", reason: "unconfirmed" })).toContain("приходил ли клиент раньше");
});
