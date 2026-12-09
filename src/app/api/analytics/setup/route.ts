import { z } from "zod";
import { getPool } from "@/server/db";
import { errorResponse, readJson, requestOwner } from "@/server/http";
import { metrikaConfiguration } from "@/server/connections/metrika";
import { DomainError } from "@/server/errors";
import { AnalyticsSetup, analyticsCommand } from "@/server/analytics/setup";

export const dynamic="force-dynamic";
const input=z.object({businessId:z.uuid(),operation:analyticsCommand}).strict();
function service(){const config=metrikaConfiguration();if(!config)throw new DomainError("Подключение Метрики ещё не настроено",503);return new AnalyticsSetup(getPool(),config);}
const response=(value:unknown)=>Response.json(value,{headers:{"Cache-Control":"no-store"}});
export async function GET(request:Request){try{const owner=await requestOwner(request);const business=z.uuid().parse(new URL(request.url).searchParams.get("businessId"));return response({operations:await service().list(owner,business)});}catch(error){return errorResponse(error);}}
export async function POST(request:Request){try{const owner=await requestOwner(request,true);const value=input.parse(await readJson(request));return response(await service().run(owner,value.businessId,value.operation));}catch(error){return errorResponse(error);}}
