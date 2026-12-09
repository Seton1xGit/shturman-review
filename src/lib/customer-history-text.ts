import type { LedgerHistory } from "./customer-ledger-api";

const labels = { new: "Новая", booked: "Записался", paid: "Оплатил", lost: "Не стал клиентом" } as const;
export const customerPaymentTime = (value: string) => new Date(value).toLocaleString("ru-RU", { timeZone: "Europe/Moscow", dateStyle: "short", timeStyle: "medium" });
export function describeCustomerChange(change: LedgerHistory["changes"][number], people: LedgerHistory["people"]): string {
  const { before, after } = change;
  const reference = (id: string | null) => people.find(person => person.id === id)?.reference ?? "номер не получен";
  const parts = [change.kind === "undo" ? "Возврат изменения." : before.status === "paid" && after.status === "paid" ? "Владелец уточнил оплату." : "Владелец изменил результат."];
  if (before.status !== after.status) parts.push(`«${labels[before.status]}» → «${labels[after.status]}».`);
  if (before.customerId !== after.customerId) {
    if (before.customerId && after.customerId) parts.push(`Номер клиента: «${reference(before.customerId)}» → «${reference(after.customerId)}».`);
    else if (after.customerId) parts.push(`Номер клиента: «${reference(after.customerId)}».`);
    else if (before.customerId) parts.push(`Снята оплата номера «${reference(before.customerId)}».`);
  }
  if (before.paidAt !== after.paidAt) {
    if (before.paidAt && after.paidAt) parts.push(`Время оплаты: ${customerPaymentTime(before.paidAt)} → ${customerPaymentTime(after.paidAt)} (Москва).`);
    else if (after.paidAt) parts.push(`Время оплаты: ${customerPaymentTime(after.paidAt)} (Москва).`);
    else if (before.paidAt) parts.push(`Прежнее время оплаты: ${customerPaymentTime(before.paidAt)} (Москва).`);
  }
  return parts.join(" ");
}
