import { z } from "zod";
import { getPool } from "../../../../server/db";
import { errorResponse, readJson, requestOwner } from "../../../../server/http";
import { DomainError } from "../../../../server/errors";
import { CampaignPreparations } from "../../../../server/campaigns/preparations";
import { CampaignPreparationCommands } from "../../../../server/campaigns/preparation-commands";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const owner = await requestOwner(request), query = new URL(request.url).searchParams;
    if ([...query.keys()].some(key => query.getAll(key).length !== 1)) throw new DomainError("Укажите бюджет один раз.");
    const { planId } = z.object({ planId: z.uuid() }).strict().parse(Object.fromEntries(query));
    const preparation = await new CampaignPreparations(getPool()).read(owner, planId);
    return Response.json({ preparation }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}

export async function POST(request: Request) {
  try {
    const owner = await requestOwner(request, true);
    if (new URL(request.url).searchParams.size) throw new DomainError("Передайте параметры команды только в теле запроса.");
    const preparation = await new CampaignPreparationCommands(getPool()).execute(owner, await readJson(request));
    return Response.json({ preparation }, { status: 202, headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
