import { getPool } from "../../../../server/db";
import { requestOwner } from "../../../../server/http";
import { BusinessDescriptions } from "../../../../server/businesses/descriptions";
import { businessDescriptionHandlers } from "../../../../server/businesses/descriptions-http";
export const runtime = "nodejs";
type Context = { params: Promise<{ id: string }> };
const handlers = () => businessDescriptionHandlers({ owner: requestOwner, service: new BusinessDescriptions(getPool()) });
export async function GET(request: Request, context: Context) { return handlers().GET(request, (await context.params).id); }
export async function PATCH(request: Request, context: Context) { return handlers().PATCH(request, (await context.params).id); }
