import {z} from "zod";
const id=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const count=z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER);
const result=z.object({totals:z.object({visits:count,goalReaches:count,goalUsers:count,goalVisits:count}),quality:z.object({reliable:z.boolean(),reasons:z.array(z.enum(["sampled","incomplete","rounded","stale"]))}),fetchedAt:z.iso.datetime(),dataLagSeconds:z.number().int().nonnegative()});
export const verificationResponse=z.object({verification:z.object({id:z.uuid(),connectionId:z.uuid(),counterId:id,goalId:id,website:z.string().min(1).max(2048),entryUrl:z.url().max(2048),state:z.enum(["waiting","confirmed","expired","stale"]),code:z.string().min(1).max(4096).nullable(),createdAt:z.iso.datetime(),expiresAt:z.iso.datetime(),checkedAt:z.iso.datetime().nullable(),nextCheckAt:z.iso.datetime(),result:result.nullable(),errorCode:z.enum(["unavailable","unauthorized","forbidden","quota","invalid_response","configuration_changed"]).nullable()}).superRefine((value,context)=>{
 if(value.state==="confirmed"&&(!value.checkedAt||value.errorCode||!value.result?.quality.reliable||value.result.quality.reasons.length||!Object.values(value.result.totals).every(n=>n>0)))context.addIssue({code:"custom",message:"Подтверждение не доказано"});
 if((value.state==="waiting")!==(value.code!==null))context.addIssue({code:"custom",message:"Неподходящая инструкция"});
}).nullable()});
export type VerificationState=z.infer<typeof verificationResponse>["verification"];
export function verificationSnippet(id:string,counterId:number,eventName:string){return `<script>\nif (new URLSearchParams(window.location.search).get('shturman_check') === '${id}') {\n  ym(${counterId}, 'reachGoal', '${eventName}');\n}\n</script>`;}
export function parseVerification(body:unknown,scope:{businessId:string;connectionId:string;counterId:number;goalId:number;website:string}):VerificationState{
 const parsed=verificationResponse.safeParse(body);if(!parsed.success)throw new Error("Сервис вернул неполную проверку. Обновите страницу.");
 const value=parsed.data.verification;if(!value||value.state==="stale")return value;
 const expected=new URL(scope.website);expected.hash="";expected.searchParams.set("shturman_check",value.id);
 if(value.connectionId!==scope.connectionId||value.counterId!==scope.counterId||value.goalId!==scope.goalId||value.website!==scope.website||value.entryUrl!==expected.href||value.state==="waiting"&&value.code!==verificationSnippet(value.id,scope.counterId,`shturman_check_${scope.businessId.replaceAll("-","")}`))throw new Error("Сайт или подключение проверки изменились. Обновите страницу.");
 return value;
}
