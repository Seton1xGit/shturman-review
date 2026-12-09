import { z } from "zod";

const state = z.enum(["inactive", "waiting", "preparing", "queued", "sending", "unknown", "uploaded", "rejected", "canceled", "stale", "conflict"]);
const reason = z.enum(["test", "existing", "source_changed", "history_changed", "payment_changed", "unconfirmed", "missing_payment", "goal_not_ready", "identifier_missing", "goal_rejected", "goal_conflict", "goal_stale"]);
export const customerProjectionStatus = z.object({
  businessId: z.uuid(), personId: z.uuid(), testMode: z.boolean(), state, reason: reason.nullable(), uploadedBefore: z.boolean(),
  updatedAt: z.iso.datetime({ precision: 3 }).nullable(), needsAttention: z.boolean(), attribution: z.literal("unknown"),
}).strict().refine(value => value.state !== "uploaded" || value.uploadedBefore);
export type CustomerProjectionStatus = z.infer<typeof customerProjectionStatus>;
const query = z.object({ businessId: z.uuid(), personId: z.uuid(), testMode: z.enum(["true", "false"]).transform(value => value === "true") }).strict();
export function customerProjectionStatusQuery(params: URLSearchParams) {
  const entries = z.array(z.tuple([z.string(), z.string()])).refine(value => new Set(value.map(([key]) => key)).size === value.length).parse([...params]);
  return query.parse(Object.fromEntries(entries));
}
const reasons: Record<z.infer<typeof reason>, string> = {
  test: "Тестовая оплата не передаётся как новый клиент.", existing: "Вы указали, что клиент приходил раньше. Эта оплата не передаётся как новый клиент.",
  source_changed: "Подключение Метрики или сайт изменились. Проверьте подключение и настройку аналитики.",
  history_changed: "Первая оплата изменилась. Уточните, приходил ли клиент раньше.", payment_changed: "Запись об оплате или история клиента изменились. Прежний результат нельзя применить к текущей записи.",
  unconfirmed: "Укажите, приходил ли клиент раньше.", missing_payment: "Сначала подтвердите оплату по своей записи.",
  goal_not_ready: "Готовим передачу оплаты: проверяем цель в Метрике.", identifier_missing: "В заявке нет номера посетителя Метрики. Проверьте установку кода на сайте; эту оплату связать с посетителем пока нельзя.",
  goal_rejected: "Метрика отклонила создание цели оплаты. Проверьте подключение и настройки аналитики.",
  goal_conflict: "Данные цели оплаты расходятся. Проверьте настройки аналитики.", goal_stale: "Подключение цели оплаты изменилось. Проверьте настройки аналитики.",
};
const states: Record<z.infer<typeof state>, string> = {
  inactive: "Передача оплаты пока недоступна.", waiting: "Оплата ожидает автоматической подготовки.", preparing: "Готовим передачу оплаты.", queued: "Оплата ожидает передачи.",
  sending: "Проверяем, приняла ли Метрика оплату. Повторно её не отправляем.", unknown: "Проверяем, приняла ли Метрика оплату. Повторно её не отправляем.",
  uploaded: "Метрика приняла загрузку оплаты. Связь с рекламой ещё не подтверждена.", rejected: "Метрика отклонила загрузку оплаты. Проверьте подключение и настройки аналитики.",
  canceled: "Подготовленная передача отменена: запись об оплате или подключение изменились.", stale: "Запись об оплате или подключение изменились. Прежний результат нельзя применить к текущей записи.",
  conflict: "Результаты передачи расходятся. Нужно проверить настройки аналитики.",
};
export function describeProjectionStatus(value: CustomerProjectionStatus) {
  const message = value.reason ? reasons[value.reason] : states[value.state];
  return message + (value.uploadedBefore && value.state !== "uploaded" ? " Ранее Метрика уже приняла загрузку этой оплаты. Изменение записи здесь не удаляет её из Метрики. Связь с рекламой ещё не подтверждена." : "");
}
