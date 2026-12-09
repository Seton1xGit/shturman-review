import { z } from "zod";
import { requestOwner, readJson, errorResponse } from "@/server/http";
import { getPool } from "@/server/db";
import { DirectConnections, directConfiguration } from "@/server/connections/direct";

export const dynamic = "force-dynamic";
const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("begin") }),
  z.object({ action: z.literal("redeem"), attemptId: z.uuid(), code: z.string().trim().regex(/^[A-Za-z0-9_-]{4,512}$/) }),
  z.object({ action: z.literal("confirm"), attemptId: z.uuid() }),
  z.object({ action: z.literal("disconnect") }),
]);
const response = (value: unknown) => Response.json(value, { headers: { "Cache-Control": "no-store" } });
export async function GET(request: Request) {
  try {
    const owner = await requestOwner(request);
    return response(await new DirectConnections(getPool(), directConfiguration()).state(owner));
  } catch (error) { return errorResponse(error); }
}
export async function POST(request: Request) {
  try {
    const owner = await requestOwner(request, true);
    const input = actionSchema.parse(await readJson(request));
    const service = new DirectConnections(getPool(), directConfiguration());
    if (input.action === "begin") return response(await service.begin(owner));
    if (input.action === "redeem") return response(await service.redeem(owner, input.attemptId, input.code));
    if (input.action === "confirm") return response(await service.confirm(owner, input.attemptId));
    return response(await service.disconnect(owner));
  } catch (error) { return errorResponse(error); }
}
