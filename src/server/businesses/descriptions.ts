import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { businessInput } from "./schema";
import { recordEvent } from "./store";
import { businessDescriptionFields, businessDescriptionSchema, type BusinessDescription } from "../../lib/business-description";

const commandSchema = z.object({
  operationId: z.uuid(), expectedHash: z.string().regex(/^[a-f0-9]{64}$/),
  values: businessInput.omit({ id: true }).strict(),
}).strict();
const labels = { name: "название", services: "услуги", city: "город и район", website: "сайт", offer: "предложение клиентам" };

export class BusinessDescriptions {
  constructor(private readonly pool: Pool) {}

  private async current(db: Pool | PoolClient, owner: string, business: string): Promise<BusinessDescription> {
    const row = (await db.query('SELECT id AS "businessId",business_description_values(b) AS values,business_description_hash(business_description_values(b)) AS "contentHash" FROM businesses b WHERE id=$1 AND owner_id=$2', [business, owner])).rows[0];
    if (!row) throw new DomainError("Бизнес не найден.", 404);
    return businessDescriptionSchema.parse(row);
  }

  async read(owner: string, business: string) {
    z.uuid().parse(business);
    return this.current(this.pool, owner, business);
  }

  async save(owner: string, business: string, input: unknown) {
    z.uuid().parse(business);
    const value = commandSchema.parse(input);
    const requestHash = createHash("sha256").update(JSON.stringify([
      "business-description:v1", owner, business, value.expectedHash,
      ...businessDescriptionFields.map(key => value.values[key]),
    ])).digest("hex");
    return transaction(this.pool, async db => {
      if (!(await db.query('SELECT id FROM "user" WHERE id=$1 FOR KEY SHARE', [owner])).rowCount ||
          !(await db.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE", [business, owner])).rowCount) throw new DomainError("Бизнес не найден.", 404);
      const current = await this.current(db, owner, business);
      const replay = (await db.query<{ request_hash: string; changed_fields: string[] }>("SELECT request_hash,changed_fields FROM business_description_commands WHERE owner_id=$1 AND business_id=$2 AND operation_id=$3", [owner, business, value.operationId])).rows[0];
      if (replay) {
        if (replay.request_hash !== requestHash) throw new DomainError("Этот номер сохранения уже использован для другого описания.", 409);
        return { current, changedFields: replay.changed_fields, replayed: true };
      }
      if (current.contentHash !== value.expectedHash) throw new DomainError("Описание изменилось в другой вкладке. Обновите данные и повторите изменение.", 409);
      const changedFields = businessDescriptionFields.filter(key => current.values[key] !== value.values[key]);
      if (changedFields.length) await db.query("UPDATE businesses SET name=$3,services=$4,city=$5,website=$6,offer=$7 WHERE id=$1 AND owner_id=$2", [business, owner, ...businessDescriptionFields.map(key => value.values[key])]);
      const updated = await this.current(db, owner, business), id = randomUUID();
      await db.query("INSERT INTO business_description_commands(id,owner_id,business_id,operation_id,request_hash,before_values,after_values,before_hash,after_hash,changed_fields) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [id, owner, business, value.operationId, requestHash, JSON.stringify(current.values), JSON.stringify(updated.values), current.contentHash, updated.contentHash, changedFields]);
      await recordEvent(db, owner, business, `business-description:${id}`, "business_description_saved",
        changedFields.length ? `Изменено описание бизнеса: ${changedFields.map(key => labels[key]).join(", ")}. Подготовленные объявления не переписаны; новые показы не запускались.` : "Описание проверено: изменений нет. Показы не запускались.",
        { commandId: id, operationId: value.operationId, changedFields });
      return { current: updated, changedFields, replayed: false };
    });
  }
}
