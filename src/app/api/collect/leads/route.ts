import { collectionHeaders, collectionSourceQuery, leadCollectionService, readCollectionBody } from "../../../../server/analytics/lead-collection-http";
import { DomainError } from "../../../../server/errors";
import { errorResponse } from "../../../../server/http";

export const dynamic = "force-dynamic";
export async function OPTIONS(request: Request) {
  try {
    const id = collectionSourceQuery(request), origin = request.headers.get("origin") ?? "";
    const requested = (request.headers.get("access-control-request-headers") ?? "").toLowerCase().split(",").map(value => value.trim()).filter(Boolean);
    if (request.headers.get("access-control-request-method") !== "POST" || requested.some(value => !["content-type", "x-shturman-key"].includes(value))) throw new DomainError("Такой способ передачи обращения не поддерживается.", 403);
    await leadCollectionService().preflight(id, origin);
    return new Response(null, { status: 204, headers: { ...collectionHeaders(origin), "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type, X-Shturman-Key" } });
  } catch (error) { return errorResponse(error); }
}
export async function POST(request: Request) {
  let allowedOrigin: string | null = null;
  try {
    const id = collectionSourceQuery(request), origin = request.headers.get("origin") ?? "", service = leadCollectionService();
    await service.preflight(id, origin); allowedOrigin = origin;
    let firstReceipt = false;
    const result = await service.accept(id, request.headers.get("x-shturman-key") ?? "", origin, await readCollectionBody(request), first => { firstReceipt = first; });
    return Response.json(result, { status: 202, headers: { ...collectionHeaders(origin), "X-Shturman-First-Receipt": firstReceipt ? "1" : "0" } });
  } catch (error) {
    const response = errorResponse(error);
    if (allowedOrigin) for (const [key, value] of Object.entries(collectionHeaders(allowedOrigin))) response.headers.set(key, value);
    if (response.status === 429) response.headers.set("Retry-After", "60");
    return response;
  }
}
