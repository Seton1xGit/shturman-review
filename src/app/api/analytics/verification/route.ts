import {z} from "zod";
import {getPool} from "@/server/db";
import {errorResponse,readJson,requestOwner} from "@/server/http";
import {metrikaConfiguration} from "@/server/connections/metrika";
import {DomainError} from "@/server/errors";
import {AnalyticsVerification} from "@/server/analytics/verification";
export const dynamic="force-dynamic";
const input=z.discriminatedUnion("action",[z.object({businessId:z.uuid(),action:z.literal("begin")}).strict(),z.object({businessId:z.uuid(),action:z.literal("check"),verificationId:z.uuid()}).strict()]);
function service(){const config=metrikaConfiguration();if(!config)throw new DomainError("Подключение Метрики ещё не настроено",503);return new AnalyticsVerification(getPool(),config);}
const response=(value:unknown)=>Response.json(value,{headers:{"Cache-Control":"no-store"}});
export async function GET(request:Request){try{const owner=await requestOwner(request),business=z.uuid().parse(new URL(request.url).searchParams.get("businessId"));return response(await service().state(owner,business));}catch(error){return errorResponse(error);}}
export async function POST(request:Request){try{const owner=await requestOwner(request,true),value=input.parse(await readJson(request));return response(value.action==="begin"?await service().begin(owner,value.businessId):await service().check(owner,value.businessId,value.verificationId));}catch(error){return errorResponse(error);}}
