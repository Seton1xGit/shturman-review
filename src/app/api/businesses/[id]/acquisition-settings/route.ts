import { getPool } from "../../../../../server/db";
import { requestOwner } from "../../../../../server/http";
import { BusinessAcquisitionSettings } from "../../../../../server/businesses/acquisition-settings";
import { acquisitionSettingsHandlers } from "../../../../../server/businesses/acquisition-settings-http";
export const runtime="nodejs";
type Context={params:Promise<{id:string}>};
const handlers=()=>acquisitionSettingsHandlers({owner:requestOwner,service:new BusinessAcquisitionSettings(getPool())});
export async function GET(request:Request,context:Context) { return handlers().GET(request,(await context.params).id); }
export async function POST(request:Request,context:Context) { return handlers().POST(request,(await context.params).id); }
