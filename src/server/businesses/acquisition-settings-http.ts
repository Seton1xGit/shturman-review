import type { BusinessAcquisitionSettings } from "./acquisition-settings";
import { errorResponse, readJson } from "../http";

type Dependencies = { owner: (request: Request, mutation?: boolean) => Promise<string>; service: BusinessAcquisitionSettings };
export function acquisitionSettingsHandlers({ owner, service }: Dependencies) {
  return {
    GET: async (request: Request, business: string) => {
      try { return Response.json(await service.read(await owner(request),business),{headers:{"Cache-Control":"no-store"}}); }
      catch(error) { return errorResponse(error); }
    },
    POST: async (request: Request, business: string) => {
      try { const id=await owner(request,true); return Response.json(await service.save(id,business,await readJson(request)),{headers:{"Cache-Control":"no-store"}}); }
      catch(error) { return errorResponse(error); }
    },
  };
}
