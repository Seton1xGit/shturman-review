import type { BusinessDescriptions } from "./descriptions";
import { errorResponse, readJson } from "../http";

type Dependencies = { owner: (request: Request, mutation?: boolean) => Promise<string>; service: BusinessDescriptions };
export function businessDescriptionHandlers({ owner, service }: Dependencies) {
  return {
    GET: async (request: Request, business: string) => {
      try { return Response.json(await service.read(await owner(request), business), { headers: { "Cache-Control": "no-store" } }); }
      catch (error) { return errorResponse(error); }
    },
    PATCH: async (request: Request, business: string) => {
      try { const id = await owner(request, true); return Response.json(await service.save(id, business, await readJson(request)), { headers: { "Cache-Control": "no-store" } }); }
      catch (error) { return errorResponse(error); }
    },
  };
}
