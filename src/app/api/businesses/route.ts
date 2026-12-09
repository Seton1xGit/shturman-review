import { getPool } from "@/server/db";
import { createBusiness, ownerOverview } from "@/server/businesses/store";
import { businessInput } from "@/server/businesses/schema";
import { errorResponse, readJson, requestOwner } from "@/server/http";

export const runtime = "nodejs";
export async function GET(request: Request) {
  try {
    const owner = await requestOwner(request);
    return Response.json(await ownerOverview(getPool(), owner), { headers: { "Cache-Control": "no-store" } });
  }
  catch (error) { return errorResponse(error); }
}
export async function POST(request: Request) {
  try {
    const owner = await requestOwner(request, true);
    const data = businessInput.parse(await readJson(request));
    return Response.json(await createBusiness(getPool(), owner, data), { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
