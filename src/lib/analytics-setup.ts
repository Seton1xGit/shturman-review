import { z } from "zod";

const id=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const analyticsOperation=z.object({
  id:z.uuid(),kind:z.enum(["counter","check_goal","lead_goal","paid_goal"]),sourceId:z.uuid(),website:z.string().min(1).max(2048),
  state:z.enum(["prepared","sending","unknown","verified","rejected","conflict","stale"]),
  counterId:id.nullable(),providerId:id.nullable(),eventName:z.string().regex(/^shturman_(check|lead|first_paid)_[a-f0-9]{32}$/).nullable(),
  mayHaveApplied:z.boolean(),message:z.string().min(1).max(2000),updatedAt:z.iso.datetime(),
  connectionConfirmed:z.boolean().optional(),connectionMessage:z.string().max(2000).optional(),
}).superRefine((value,context)=>{
  if(value.kind==="counter"&&(value.counterId!==null||value.eventName!==null))context.addIssue({code:"custom",message:"Неверная настройка счётчика"});
  if(value.kind!=="counter"&&(value.counterId===null||value.eventName===null))context.addIssue({code:"custom",message:"Неверная настройка события"});
  if(value.state==="verified"&&value.providerId===null)context.addIssue({code:"custom",message:"Нет подтверждённого номера"});
  if(value.connectionConfirmed&&(value.kind!=="counter"||value.state!=="verified"))context.addIssue({code:"custom",message:"Подключение не подтверждено"});
});
export type AnalyticsOperation=z.infer<typeof analyticsOperation>;
export const analyticsOperations=z.object({operations:z.array(analyticsOperation).max(1000)});
export function checkOperationScope(operation:AnalyticsOperation,context:{businessId:string;sourceId:string;website:string;kind:AnalyticsOperation["kind"];counterId?:number}) {
  if(operation.sourceId!==context.sourceId||operation.website!==context.website||operation.kind!==context.kind)throw new Error("Сайт или подключение изменились. Обновите подключение аналитики.");
  if(context.kind!=="counter") {
    const event=`shturman_${context.kind==="check_goal"?"check":context.kind==="paid_goal"?"first_paid":"lead"}_${context.businessId.replaceAll("-","")}`;
    if(operation.counterId!==context.counterId||operation.eventName!==event)throw new Error("Событие относится к другому сайту. Обновите подключение аналитики.");
  }
  return operation;
}
