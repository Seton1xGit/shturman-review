import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { analyticsOperation, analyticsOperations, checkOperationScope } from "../src/lib/analytics-setup";

const businessId=randomUUID(),sourceId=randomUUID();
const context={businessId,sourceId,website:"https://salon.example.test",kind:"check_goal" as const,counterId:81};
const row={id:randomUUID(),kind:"check_goal",sourceId,website:context.website,state:"verified",counterId:81,providerId:91,eventName:`shturman_check_${businessId.replaceAll("-","")}`,mayHaveApplied:true,message:"Правило подготовлено",updatedAt:"2026-11-17T12:00:00.000Z"};
it("сохраняет только публичные поля результата",()=>{
  const parsed=analyticsOperation.parse({...row,accessToken:"not-for-client-state",claim_token:"not-for-client-state"});
  expect(parsed).toEqual(row);expect(checkOperationScope(parsed,context)).toEqual(parsed);
});
it.each([{sourceId:randomUUID()},{website:"https://other.example.test"},{counterId:82},{eventName:`shturman_lead_${businessId.replaceAll("-","")}`},{eventName:`shturman_check_${randomUUID().replaceAll("-","")}`}])("не показывает результат другого сайта или события %j",change=>{
  expect(()=>checkOperationScope(analyticsOperation.parse({...row,...change}),context)).toThrow();
});
it.each([{providerId:null},{providerId:0},{counterId:null},{eventName:null},{state:"unsupported"},{updatedAt:"yesterday"},{connectionConfirmed:true},{website:""}])("не принимает повреждённый успешный результат %j",change=>{
  expect(analyticsOperation.safeParse({...row,...change}).success).toBe(false);
});
it("настройка счётчика не подменяется событием",()=>{
  expect(analyticsOperation.safeParse({...row,kind:"counter",connectionConfirmed:true}).success).toBe(false);
  expect(analyticsOperation.parse({...row,kind:"counter",counterId:null,eventName:null,connectionConfirmed:true})).toMatchObject({kind:"counter",connectionConfirmed:true});
});
it("отсутствие готовых объектов не превращается в успешную установку",()=>{
  const parsed=analyticsOperation.parse({...row,state:"unknown",providerId:null});expect(parsed.state).toBe("unknown");
  expect(analyticsOperations.parse({operations:[]})).toEqual({operations:[]});
});
