import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { CampaignPreparations } from "./preparations";

const controls = { planId: z.uuid(), preparationId: z.uuid(), operationId: z.uuid() };
export const preparationCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("prepare"), planId: z.uuid(), expectedDraftRevision: z.number().int().positive().max(2147483647), operationId: z.uuid() }).strict(),
  z.object({ action: z.literal("retry"), ...controls }).strict(),
  z.object({ action: z.literal("cancel"), ...controls }).strict(),
]);

/** Deduplicates the user command and its domain transition in the same transaction. */
export class CampaignPreparationCommands {
  constructor(private readonly pool: Pool) {}
  async execute(owner: string, input: unknown) {
    const data = preparationCommandSchema.parse(input), requestHash = createHash("sha256").update(JSON.stringify(data)).digest("hex");
    const preparations = new CampaignPreparations(this.pool);
    return transaction(this.pool, async client => {
      if (!(await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [owner])).rowCount) throw new DomainError("Владелец не найден.", 404);
      const previous = (await client.query<{ preparation_id: string; request_hash: string }>("SELECT preparation_id,request_hash FROM campaign_preparation_commands WHERE owner_id=$1 AND operation_id=$2", [owner, data.operationId])).rows[0];
      if (previous) {
        if (previous.request_hash !== requestHash) throw new DomainError("Этот номер команды уже использован для другого действия.", 409);
        return preparations.readIntent(owner, previous.preparation_id, client);
      }
      let preparation;
      if (data.action === "prepare") {
        const { action: _action, ...start } = data; void _action;
        preparation = await preparations.start(owner, start, client);
      } else {
        if (!(await client.query("SELECT id FROM campaign_preparations WHERE id=$1 AND owner_id=$2 AND plan_id=$3", [data.preparationId, owner, data.planId])).rowCount)
          throw new DomainError("Подготовка этого бюджета не найдена.", 404);
        preparation = data.action === "retry" ? await preparations.retry(owner, data.preparationId, client) : await preparations.cancel(owner, data.preparationId, client);
      }
      const job = (await client.query<{ job_id: string }>("SELECT job_id FROM campaign_preparations WHERE id=$1 AND owner_id=$2", [preparation.id, owner])).rows[0]!;
      await client.query("INSERT INTO campaign_preparation_commands(owner_id,operation_id,action,request_hash,plan_id,preparation_id,job_id) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [owner, data.operationId, data.action, requestHash, data.planId, preparation.id, job.job_id]);
      return preparation;
    });
  }
}
