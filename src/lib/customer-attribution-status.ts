import { z } from "zod";

export const customerAttributionStatus=z.object({
  businessId:z.uuid(),personId:z.uuid(),testMode:z.boolean(),
  state:z.enum(["inactive","waiting","checking","confirmed","needs_data","stale","attention"]),
  confirmed:z.boolean(),verifiedAt:z.iso.datetime({precision:3}).nullable(),
}).strict().refine(value=>value.confirmed===(value.state==="confirmed")&&
  (value.confirmed?(value.verifiedAt!==null&&!value.testMode):value.verifiedAt===null)&&
  (!value.testMode||value.state==="inactive"));
export type CustomerAttributionStatus=z.infer<typeof customerAttributionStatus>;
export function describeAttributionStatus(value:CustomerAttributionStatus):string{
  switch(value.state){
    case "confirmed":return "По сохранённым данным первая оплата связана с нашей рекламной кампанией.";
    case "inactive":return "Тестовые оплаты не учитываются как реальные клиенты из рекламы.";
    case "waiting":return "Результата проверки рекламной связи пока нет. Это не означает, что клиент пришёл без рекламы.";
    case "checking":return "Проверяем связь первой оплаты с рекламной кампанией. Результат ещё не готов.";
    case "needs_data":return "Сохранённых данных недостаточно, чтобы подтвердить рекламный источник первой оплаты.";
    case "stale":return "Прежний результат больше не актуален. Для подтверждения рекламной связи нужна новая проверка.";
    case "attention":return "Проверку рекламной связи не удалось завершить. Подтверждённого результата сейчас нет.";
  }
}
