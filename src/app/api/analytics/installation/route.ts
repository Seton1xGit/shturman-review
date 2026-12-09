import { z } from "zod";
import { getPool } from "@/server/db";
import { errorResponse, requestOwner } from "@/server/http";
import { MetrikaConnections, metrikaConfiguration } from "@/server/connections/metrika";

export const dynamic="force-dynamic";
export async function GET(request:Request) {
  try {
    const owner=await requestOwner(request);
    const business=z.uuid().parse(new URL(request.url).searchParams.get("businessId"));
    const installation=await new MetrikaConnections(getPool(),metrikaConfiguration()).installation(owner,business);
    return Response.json(installation,{headers:{"Cache-Control":"no-store"}});
  } catch(error) { return errorResponse(error); }
}
