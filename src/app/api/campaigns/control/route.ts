import { z } from "zod";
import { getPool } from "../../../../server/db";
import { errorResponse, readJson, requestOwner } from "../../../../server/http";
import { DomainError } from "../../../../server/errors";
import { directConfiguration } from "../../../../server/connections/direct";
import { CampaignControlOperations } from "../../../../server/campaigns/control-operations";
import { CampaignControlWorker } from "../../../../server/campaigns/control-worker";

export const runtime = "nodejs";
const command = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["launch", "stop"]), executionId: z.uuid(), campaignId: z.number().int().positive().safe(), operationId: z.uuid() }).strict(),
  z.object({ action: z.literal("restore"), id: z.uuid(), operationId: z.uuid() }).strict(),
  z.object({ action: z.literal("cancel"), id: z.uuid() }).strict(),
]);

export async function GET(request: Request) {
  try {
    const owner = await requestOwner(request), query = new URL(request.url).searchParams;
    if ([...query.keys()].some(key => query.getAll(key).length !== 1)) throw new DomainError("Укажите параметры один раз.");
    const selection = z.union([z.object({ id: z.uuid() }).strict(), z.object({ businessId: z.uuid() }).strict()]).parse(Object.fromEntries(query));
    const store = new CampaignControlOperations(getPool());
    return Response.json("id" in selection ? { operation: await store.read(owner, selection.id) }
      : { businessId: selection.businessId, operations: await store.history(owner, selection.businessId), targets: await store.targets(owner, selection.businessId) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}

export async function POST(request: Request) {
  try {
    const owner = await requestOwner(request, true);
    if (new URL(request.url).searchParams.size) throw new DomainError("Передайте команду только в теле запроса.");
    const input = command.parse(await readJson(request)), pool = getPool();
    const worker = new CampaignControlWorker(pool, directConfiguration());
    const operation = input.action === "cancel" ? await new CampaignControlOperations(pool).cancel(owner, input.id)
      : input.action === "restore" ? await worker.restore(owner, input.id, input.operationId)
        : await worker.prepare(owner, { operationId: input.operationId, executionId: input.executionId,
          campaignId: input.campaignId, kind: input.action === "stop" ? "stop" : "moderate",
          explanation: input.action === "stop" ? "Владелец запросил остановку рекламы. Уже потраченные деньги остаются в расходах." : "Владелец запросил запуск подготовленной рекламы в пределах своего бюджета." });
    return Response.json({ operation }, { status: input.action === "cancel" ? 200 : 202, headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
