import {randomUUID} from "node:crypto";
import {describe,it,expect} from "vitest";
import {parseVerification,verificationSnippet} from "../src/lib/analytics-verification";
const scope={businessId:randomUUID(),connectionId:randomUUID(),counterId:81,goalId:101,website:"https://salon.example/"};
function fixture(){const id:string=randomUUID(),entry=new URL(scope.website);entry.searchParams.set("shturman_check",id);return {verification:{id,connectionId:scope.connectionId,counterId:81,goalId:101,website:scope.website,entryUrl:entry.href,state:"waiting",code:verificationSnippet(id,81,`shturman_check_${scope.businessId.replaceAll("-","")}`) as string|null,createdAt:"2026-11-17T12:00:00.000Z",expiresAt:"2026-11-17T12:45:00.000Z",checkedAt:null as string|null,nextCheckAt:"2026-11-17T12:00:00.000Z",result:null as null|{totals:{visits:number;goalReaches:number;goalUsers:number;goalVisits:number};quality:{reliable:boolean;reasons:string[]};fetchedAt:string;dataLagSeconds:number},errorCode:null as string|null}};}
describe("Публичное состояние проверки установки",()=>{
 it("принимает ожидание и точный текст вставки",()=>{expect(parseVerification(fixture(),scope)).toMatchObject({state:"waiting",counterId:81,goalId:101});});
 it("пустое состояние не означает подтверждения",()=>{expect(parseVerification({verification:null},scope)).toBeNull();});
 it("не сохраняет посторонние поля ответа",()=>{const body=fixture();Object.assign(body.verification,{tokens_envelope:"private-fixture"});expect(JSON.stringify(parseVerification(body,scope))).not.toContain("private-fixture");});
 it.each([
  ["другое подключение",(v:ReturnType<typeof fixture>["verification"])=>{v.connectionId=randomUUID();}],
  ["другой счётчик",(v:ReturnType<typeof fixture>["verification"])=>{v.counterId=82;}],
  ["другая цель",(v:ReturnType<typeof fixture>["verification"])=>{v.goalId=102;}],
  ["другой сайт",(v:ReturnType<typeof fixture>["verification"])=>{v.website="https://other.example/";}],
  ["посторонняя ссылка",(v:ReturnType<typeof fixture>["verification"])=>{v.entryUrl="https://other.example/";}],
  ["иной номер ссылки",(v:ReturnType<typeof fixture>["verification"])=>{v.entryUrl=`${scope.website}?shturman_check=${randomUUID()}`;}],
  ["изменённая вставка",(v:ReturnType<typeof fixture>["verification"])=>{v.code="<script>alert(1)</script>";}],
  ["нет вставки",(v:ReturnType<typeof fixture>["verification"])=>{v.code=null;}],
  ["неверный номер",(v:ReturnType<typeof fixture>["verification"])=>{v.id="broken";}],
  ["нулевой номер цели",(v:ReturnType<typeof fixture>["verification"])=>{v.goalId=0;}],
  ["неверная дата",(v:ReturnType<typeof fixture>["verification"])=>{v.checkedAt="broken";}],
 ])("отклоняет неподходящий ответ: %s",(_name,change)=>{const body=fixture();change(body.verification);expect(()=>parseVerification(body,scope)).toThrow();});
 it("отклоняет подтверждение без отчёта",()=>{const body=fixture();Object.assign(body.verification,{state:"confirmed",code:null,checkedAt:"2026-11-17T12:01:00.000Z"});expect(()=>parseVerification(body,scope)).toThrow();});
 it("принимает подтверждение только с положительным качественным отчётом",()=>{const body=fixture();Object.assign(body.verification,{state:"confirmed",code:null,checkedAt:"2026-11-17T12:01:00.000Z",result:{totals:{visits:1,goalReaches:1,goalUsers:1,goalVisits:1},quality:{reliable:true,reasons:[]},fetchedAt:"2026-11-17T12:01:00.000Z",dataLagSeconds:0}});expect(parseVerification(body,scope)?.state).toBe("confirmed");body.verification.result!.quality.reliable=false;expect(()=>parseVerification(body,scope)).toThrow();});
 it("нулевой отчёт не подтверждает установку",()=>{const body=fixture();Object.assign(body.verification,{state:"confirmed",code:null,checkedAt:"2026-11-17T12:01:00.000Z",result:{totals:{visits:0,goalReaches:0,goalUsers:0,goalVisits:0},quality:{reliable:true,reasons:[]},fetchedAt:"2026-11-17T12:01:00.000Z",dataLagSeconds:0}});expect(()=>parseVerification(body,scope)).toThrow();});
 it("старое подключение разрешает только предупреждение без ссылки и вставки",()=>{const body=fixture();Object.assign(body.verification,{state:"stale",connectionId:randomUUID(),website:"https://old.example/",code:null});expect(parseVerification(body,scope)?.state).toBe("stale");body.verification.code="old";expect(()=>parseVerification(body,scope)).toThrow();});
});
