import { z } from "zod";
import { createBudget } from "@/server/businesses/store";
import { budgetInput } from "@/server/businesses/schema";
import { getPool } from "@/server/db";
import { errorResponse, readJson, requestOwner } from "@/server/http";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const owner = await requestOwner(request, true);
    const { id } = await context.params;
    const businessId = z.uuid().parse(id);
    const data = budgetInput.parse(await readJson(request));
    return Response.json({ id: await createBudget(getPool(), owner, businessId, data) }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
