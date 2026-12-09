import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { customerAttributionStatus,describeAttributionStatus } from "../src/lib/customer-attribution-status";
import { customerProjectionStatusQuery } from "../src/lib/customer-projection-status";
const base={businessId:randomUUID(),personId:randomUUID(),testMode:false,confirmed:false,verifiedAt:null};
it.each(["waiting","checking","needs_data","stale","attention"] as const)("описывает %s без ложного успеха",state=>{
  const parsed=customerAttributionStatus.parse({...base,state});expect(describeAttributionStatus(parsed)).not.toBe("");
  expect(customerAttributionStatus.safeParse({...parsed,confirmed:true}).success).toBe(false);
});
it("подтверждение требует время и реальный режим",()=>{
  const value={...base,state:"confirmed",confirmed:true,verifiedAt:"2026-12-03T00:00:00.000Z"};
  expect(customerAttributionStatus.safeParse(value).success).toBe(true);
  expect(customerAttributionStatus.safeParse({...value,testMode:true}).success).toBe(false);
  expect(customerAttributionStatus.safeParse({...value,verifiedAt:null}).success).toBe(false);
  expect(customerAttributionStatus.safeParse({...value,sourceHash:"private"}).success).toBe(false);
  expect(customerAttributionStatus.safeParse({...value,state:"waiting"}).success).toBe(false);
});
it("тестовый режим допускает только отдельное неактивное состояние",()=>{
  expect(customerAttributionStatus.safeParse({...base,testMode:true,state:"inactive"}).success).toBe(true);
  expect(customerAttributionStatus.safeParse({...base,testMode:true,state:"checking"}).success).toBe(false);
});
it("запрос требует явный режим и не принимает чужие параметры и повторы",()=>{
  const q=new URLSearchParams({businessId:base.businessId,personId:base.personId,testMode:"false"});
  expect(customerProjectionStatusQuery(q)).toMatchObject({testMode:false});
  q.append("ownerId","other");expect(()=>customerProjectionStatusQuery(q)).toThrow();q.delete("ownerId");
  q.append("personId",base.personId);expect(()=>customerProjectionStatusQuery(q)).toThrow();q.delete("personId");q.set("personId",base.personId);q.delete("testMode");expect(()=>customerProjectionStatusQuery(q)).toThrow();
});
