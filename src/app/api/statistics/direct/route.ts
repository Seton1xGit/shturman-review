import { getPool } from "../../../../server/db";
import { directConfiguration } from "../../../../server/connections/direct";
import { errorResponse, readJson, requestOwner } from "../../../../server/http";
import { DomainError } from "../../../../server/errors";
import { DirectStatisticsService } from "../../../../server/statistics/direct";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const owner = await requestOwner(request);
    const query = new URL(request.url).searchParams;
    if ([...query.keys()].some(key => query.getAll(key).length !== 1)) throw new DomainError("Укажите каждое поле периода один раз.");
    const statistics = await new DirectStatisticsService(getPool(), directConfiguration()).view(owner, Object.fromEntries(query));
    return Response.json({ statistics }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}

export async function POST(request: Request) {
  try {
    const owner = await requestOwner(request, true);
    const statistics = await new DirectStatisticsService(getPool(), directConfiguration()).refresh(owner, await readJson(request));
    return Response.json({ statistics }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
