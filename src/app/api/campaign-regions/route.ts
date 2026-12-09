import { z } from "zod";
import { CampaignRegions, readRegions } from "../../../server/campaigns/regions";
import { directConfiguration } from "../../../server/connections/direct";
import { getPool } from "../../../server/db";
import { errorResponse, readJson, requestOwner } from "../../../server/http";

export const dynamic = "force-dynamic";
const response = (data: unknown) => Response.json(data, { headers: { "Cache-Control": "private, no-store" } });
export async function GET(request: Request) {
  try {
    const owner = await requestOwner(request);
    return response(await readRegions(getPool(), owner, z.uuid().parse(new URL(request.url).searchParams.get("businessId"))));
  } catch (error) { return errorResponse(error); }
}
export async function POST(request: Request) {
  try {
    const owner = await requestOwner(request, true);
    const { action, ...payload } = z.object({ action: z.enum(["search", "save"]) }).passthrough().parse(await readJson(request));
    const service = new CampaignRegions(getPool(), directConfiguration());
    if (action === "search") {
      const input = z.object({ businessId: z.uuid(), name: z.string() }).strict().parse(payload);
      return response(await service.search(owner, input.businessId, input.name));
    }
    return response(await service.save(owner, payload));
  } catch (error) { return errorResponse(error); }
}
