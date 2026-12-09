import { z } from "zod";
import { collectionCommand } from "../../../../lib/lead-collection";
import { leadCollectionService } from "../../../../server/analytics/lead-collection-http";
import { DomainError } from "../../../../server/errors";
import { errorResponse, readJson, requestOwner } from "../../../../server/http";

export const dynamic = "force-dynamic";
const response = (value: unknown) => Response.json(value, { headers: { "Cache-Control": "no-store" } });
export async function GET(request: Request) {
  try {
    const owner = await requestOwner(request), query = new URL(request.url).searchParams;
    if ([...query.keys()].some(key => !["businessId", "testMode"].includes(key)) || query.getAll("businessId").length !== 1 || query.getAll("testMode").length !== 1) throw new DomainError("Выберите бизнес и режим.");
    const business = z.uuid().parse(query.get("businessId")), mode = z.enum(["true", "false"]).parse(query.get("testMode")) === "true", service = leadCollectionService();
    const source = await service.get(owner, business, mode);
    return response({ source, installation: source?.state === "active" ? await service.installation(owner, business, source.id) : null });
  } catch (error) { return errorResponse(error); }
}
export async function POST(request: Request) {
  try {
    const owner = await requestOwner(request, true);
    if (new URL(request.url).search) throw new DomainError("Передайте настройку в форме.");
    return response({ source: await leadCollectionService().configure(owner, collectionCommand.parse(await readJson(request))) });
  } catch (error) { return errorResponse(error); }
}
