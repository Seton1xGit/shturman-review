import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { parseRubles } from "../budgeting/money";
import { recordEvent } from "./store";
import { acquisitionSettingsSchema, type AcquisitionSettings } from "../../lib/acquisition-settings";
import { formatRubles } from "../../lib/format-money";

const command = z.object({ operationId: z.uuid(), expectedRevision: z.number().int().min(0).max(2147483645), amountRubles: z.string().trim().min(1).max(24).nullable() }).strict();
type Row = { id: string; revision: number; maximum_acquisition_kopecks: string | null; created_at: Date; request_hash: string };
function view(businessId: string, row?: Row): AcquisitionSettings {
  const amount = row?.maximum_acquisition_kopecks ?? null;
  return acquisitionSettingsSchema.parse({ businessId, revision: row?.revision ?? 0, versionId: row?.id ?? null,
    maximumAcquisitionKopecks: amount, amountRubles: amount===null ? null : `${BigInt(amount)/100n}.${(BigInt(amount)%100n).toString().padStart(2,"0")}`,
    changedAt: row?.created_at.toISOString() ?? null, currency: "RUB" });
}
export class BusinessAcquisitionSettings {
  constructor(private readonly pool: Pool) {}
  private async latest(db: PoolClient, owner: string, business: string) {
    return (await db.query<Row>("SELECT * FROM business_acquisition_setting_versions WHERE owner_id=$1 AND business_id=$2 ORDER BY revision DESC LIMIT 1", [owner,business])).rows[0];
  }
  async readWithin(db: PoolClient, owner: string, business: string) {
    z.uuid().parse(business);
    if (!(await db.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2", [business, owner])).rowCount) throw new DomainError("Бизнес не найден.", 404);
    return view(business, await this.latest(db, owner, business));
  }

  async read(owner: string, business: string) {
    z.uuid().parse(business);
    return transaction(this.pool, async db => {
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      return this.readWithin(db, owner, business);
    });
  }
  async save(owner: string, business: string, input: unknown) {
    z.uuid().parse(business); const value=command.parse(input);
    let amount: bigint | null = null;
    if (value.amountRubles!==null) {
      try { amount=parseRubles(value.amountRubles); } catch { throw new DomainError("Укажите сумму в рублях с точностью до копейки.",400); }
      if (amount<=0n) throw new DomainError("Укажите сумму больше нуля или уберите ориентир.",400);
    }
    const requestHash=createHash("sha256").update(JSON.stringify(["business-acquisition:v1",owner,business,value.expectedRevision,amount?.toString()??null])).digest("hex");
    return transaction(this.pool,async db => {
      if (!(await db.query('SELECT id FROM "user" WHERE id=$1 FOR KEY SHARE',[owner])).rowCount ||
        !(await db.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE",[business,owner])).rowCount) throw new DomainError("Бизнес не найден.",404);
      const previous=await this.latest(db,owner,business);
      const replay=(await db.query<Row>("SELECT * FROM business_acquisition_setting_versions WHERE owner_id=$1 AND business_id=$2 AND operation_id=$3",[owner,business,value.operationId])).rows[0];
      if (replay) {
        if (replay.request_hash!==requestHash) throw new DomainError("Этот номер сохранения уже использован для другого значения.",409);
        return { current:view(business,previous),appliedRevision:replay.revision,operationId:value.operationId };
      }
      if ((previous?.revision??0)!==value.expectedRevision) throw new DomainError("Настройка изменилась в другой вкладке. Загрузите сохранённое значение и повторите изменение.",409);
      const id=randomUUID(),revision=(previous?.revision??0)+1;
      const row=(await db.query<Row>("INSERT INTO business_acquisition_setting_versions(id,owner_id,business_id,revision,previous_version_id,maximum_acquisition_kopecks,operation_id,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
        [id,owner,business,revision,previous?.id??null,amount?.toString()??null,value.operationId,requestHash])).rows[0]!;
      await recordEvent(db,owner,business,`business-acquisition:${id}`,"business_acquisition_setting_changed",amount===null?"Ориентир стоимости нового клиента убран.":`Сохранён ориентир стоимости нового клиента: ${formatRubles(amount.toString())}.`,
        {versionId:id,revision,maximumAcquisitionKopecks:amount?.toString()??null});
      return {current:view(business,row),appliedRevision:revision,operationId:value.operationId};
    });
  }
}
