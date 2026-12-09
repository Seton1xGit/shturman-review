import { z } from "zod";
import { getPool } from "../../../server/db";
import { errorResponse, readJson, requestOwner } from "../../../server/http";
import { approveDraft, approveDraftInput, listDrafts, saveDraft, saveDraftInput } from "../../../server/campaigns/drafts";

export const runtime = "nodejs";
const input=z.discriminatedUnion("action",[saveDraftInput.extend({action:z.literal("save")}),approveDraftInput.extend({action:z.literal("approve")})]);
export async function GET(request: Request) {
  try { return Response.json(await listDrafts(getPool(),await requestOwner(request)),{headers:{"Cache-Control":"no-store"}}); }
  catch(error) { return errorResponse(error); }
}
export async function POST(request: Request) {
  try {
    const owner=await requestOwner(request,true);
    const parsed=input.parse(await readJson(request));
    const {action,...data}=parsed;
    const result=action==="save" ? await saveDraft(getPool(),owner,saveDraftInput.parse(data)) : await approveDraft(getPool(),owner,approveDraftInput.parse(data));
    return Response.json(result,{headers:{"Cache-Control":"no-store"}});
  } catch(error) { return errorResponse(error); }
}
