import { z } from "zod";
import { getPool } from "@/server/db";
import { errorResponse, readJson, requestOwner } from "@/server/http";
import { MetrikaConnections, metrikaConfiguration } from "@/server/connections/metrika";

export const dynamic="force-dynamic";
const business=z.uuid();
const actionSchema=z.discriminatedUnion("action",[
  z.object({action:z.literal("begin"),businessId:business}).strict(),
  z.object({action:z.literal("redeem"),businessId:business,attemptId:z.uuid(),code:z.string().regex(/^[A-Za-z0-9_-]{4,512}$/)}).strict(),
  z.object({action:z.literal("confirm"),businessId:business,attemptId:z.uuid(),counterId:z.number().int().positive().max(Number.MAX_SAFE_INTEGER)}).strict(),
  z.object({action:z.literal("disconnect"),businessId:business}).strict(),
]);
const response=(value:unknown)=>Response.json(value,{headers:{"Cache-Control":"no-store"}});
export async function GET(request:Request) {
  try {
    const owner=await requestOwner(request);
    const id=business.parse(new URL(request.url).searchParams.get("businessId"));
    return response(await new MetrikaConnections(getPool(),metrikaConfiguration()).state(owner,id));
  } catch(error) { return errorResponse(error); }
}
export async function POST(request:Request) {
  try {
    const owner=await requestOwner(request,true);
    const input=actionSchema.parse(await readJson(request));
    const service=new MetrikaConnections(getPool(),metrikaConfiguration());
    if(input.action==="begin") return response(await service.begin(owner,input.businessId));
    if(input.action==="redeem") return response(await service.redeem(owner,input.businessId,input.attemptId,input.code));
    if(input.action==="confirm") return response(await service.confirm(owner,input.businessId,input.attemptId,input.counterId));
    return response(await service.disconnect(owner,input.businessId));
  } catch(error) { return errorResponse(error); }
}
