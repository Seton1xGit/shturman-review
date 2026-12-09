import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { decryptToken } from "../auth/token-crypto";
import { recordEvent } from "../businesses/store";
import type { DirectConfiguration } from "../connections/direct";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { DirectPrerequisites, type DirectRegion } from "../integrations/direct-prerequisites";
import { DirectClient, DirectError } from "../integrations/yandex-direct";

const id = z.uuid();
const saveSchema = z.object({
  businessId: id, operationId: id, expectedRevision: z.number().int().min(0).max(2147483646), connectionVersion: id,
  regionIds: z.array(z.number().int().positive().safe()).min(1).max(50).refine(values => new Set(values).size === values.length),
}).strict();
export type SaveRegions = z.infer<typeof saveSchema>;
export type RegionSelection = { revision: number; regions: DirectRegion[]; connectionVersion: string };
export type RegionState = {
  businessId: string; revision: number; regions: DirectRegion[]; verified: boolean; connected: boolean; connectionVersion: string | null;
};
type Database = Pool | PoolClient;
type Operation = { business_id: string; request_hash: string; result: RegionSelection };
type Access = { id: string; publication_version: string; tokens_envelope: string };
const requestHash = (data: SaveRegions) => createHash("sha256").update(JSON.stringify({
  businessId: data.businessId, expectedRevision: data.expectedRevision, connectionVersion: data.connectionVersion, regionIds: [...data.regionIds].sort((a, b) => a - b),
})).digest("hex");

export async function readRegions(database: Database, owner: string, businessId: string): Promise<RegionState> {
  const row = (await database.query<{ revision: number | null; regions: DirectRegion[] | null; verified: boolean; connected: boolean; connection_version: string | null }>(
    `SELECT r.revision,r.regions,
      COALESCE(c.status='connected' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp()),false) connected,
      CASE WHEN c.status='connected' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp()) THEN c.publication_version ELSE NULL END connection_version,
      COALESCE(r.connection_version=c.publication_version AND c.status='connected' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp()),false) verified
      FROM businesses b LEFT JOIN business_direct_regions r ON r.business_id=b.id AND r.owner_id=b.owner_id
      LEFT JOIN direct_connections c ON c.owner_id=b.owner_id WHERE b.id=$1 AND b.owner_id=$2`, [id.parse(businessId), owner])).rows[0];
  if (!row) throw new DomainError("Бизнес не найден.", 404);
  return { businessId, revision: row.revision ?? 0, regions: row.regions ?? [], verified: row.verified, connected: row.connected, connectionVersion: row.connection_version };
}

export class CampaignRegions {
  constructor(private readonly pool: Pool, private readonly config: DirectConfiguration | null, private readonly fetcher: typeof fetch = fetch) {}

  private async reader(owner: string, businessId: string) {
    const state = await readRegions(this.pool, owner, businessId);
    if (!state.connected || !this.config) throw new DomainError("Подключите кабинет Директа, чтобы выбрать места показа.", 409);
    const access = (await this.pool.query<Access>(`SELECT id,publication_version,tokens_envelope FROM direct_connections
      WHERE owner_id=$1 AND status='connected' AND publication_version=$2
      AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp())`, [owner, state.connectionVersion])).rows[0];
    if (!access) throw new DomainError("Подключение изменилось. Обновите страницу.", 409);
    const tokens = z.object({ accessToken: z.string().min(1) }).safeParse(JSON.parse(decryptToken(access.tokens_envelope, `${owner}:direct:tokens:${access.id}`, this.config.encryptionKey)));
    if (!tokens.success) throw new DomainError("Не удалось прочитать подключение Директа. Подключите кабинет заново.", 409);
    return { version: access.publication_version, reader: new DirectPrerequisites(new DirectClient({ token: tokens.data.accessToken, fetcher: this.fetcher })) };
  }

  async search(owner: string, businessId: string, name: string) {
    const query = z.string().trim().min(2).max(128).parse(name);
    const { reader, version } = await this.reader(owner, businessId);
    try {
      const regions = await reader.findRegions(query);
      if ((await readRegions(this.pool, owner, businessId)).connectionVersion !== version) throw new DomainError("Подключение изменилось. Обновите страницу.", 409);
      return { regions, connectionVersion: version };
    } catch (error) { return this.failure(error); }
  }

  private failure(error: unknown): never {
    if (error instanceof DirectError) throw new DomainError("Директ не ответил корректно. Сохранённые места показа не изменились. Попробуйте позже.", 502);
    throw error;
  }

  private async previous(database: Database, owner: string, data: SaveRegions) {
    const operation = (await database.query<Operation>("SELECT business_id,request_hash,result FROM business_direct_region_operations WHERE owner_id=$1 AND operation_id=$2", [owner, data.operationId])).rows[0];
    if (!operation) return null;
    if (operation.business_id !== data.businessId || operation.request_hash !== requestHash(data)) throw new DomainError("Этот номер операции уже использован с другими параметрами.", 409);
    // JSONB may reorder object keys. Reconstruct the same public shape as the first response.
    const applied: RegionSelection = { revision: operation.result.revision, regions: operation.result.regions.map(region => ({ id: region.id, name: region.name, parents: region.parents })), connectionVersion: operation.result.connectionVersion };
    return { applied, current: await readRegions(database, owner, data.businessId) };
  }

  async save(owner: string, input: unknown): Promise<{ applied: RegionSelection; current: RegionState }> {
    const data = saveSchema.parse(input);
    // Ownership is checked even for retries. A retry never reuses an old grant for a new account.
    await readRegions(this.pool, owner, data.businessId);
    const previous = await this.previous(this.pool, owner, data);
    if (previous) return previous;
    const { reader, version } = await this.reader(owner, data.businessId);
    if (version !== data.connectionVersion) throw new DomainError("Подключение изменилось. Обновите страницу.", 409);
    let regions: DirectRegion[];
    try { regions = await reader.verifyRegions([...data.regionIds].sort((a, b) => a - b)); }
    catch (error) { return this.failure(error); }
    return transaction(this.pool, async client => {
      await client.query('SELECT id FROM "user" WHERE id=$1 FOR KEY SHARE', [owner]);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`business-regions:${owner}:${data.operationId}`]);
      if (!(await client.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE", [data.businessId, owner])).rowCount) throw new DomainError("Бизнес не найден.", 404);
      await client.query("SELECT id FROM direct_connections WHERE owner_id=$1 FOR SHARE", [owner]);
      const repeated = await this.previous(client, owner, data);
      if (repeated) return repeated;
      const current = await readRegions(client, owner, data.businessId);
      if (!current.connected || current.connectionVersion !== version || current.revision !== data.expectedRevision) throw new DomainError("Места показа или подключение изменились в другом окне. Обновите страницу.", 409);
      const applied: RegionSelection = { revision: current.revision + 1, regions, connectionVersion: version };
      await client.query(`INSERT INTO business_direct_regions(business_id,owner_id,revision,connection_version,regions) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(business_id) DO UPDATE SET revision=EXCLUDED.revision,connection_version=EXCLUDED.connection_version,regions=EXCLUDED.regions,updated_at=now()`, [data.businessId, owner, applied.revision, version, JSON.stringify(regions)]);
      await client.query("INSERT INTO business_direct_region_operations(owner_id,operation_id,business_id,request_hash,result) VALUES($1,$2,$3,$4,$5)", [owner, data.operationId, data.businessId, requestHash(data), JSON.stringify(applied)]);
      await recordEvent(client, owner, data.businessId, `business-regions:${data.operationId}`, "business_regions_saved", `Места показа сохранены: ${regions.map(region => region.name).join(", ")}. Реклама ещё не запущена.`, { revision: applied.revision, regionIds: regions.map(region => region.id) });
      return { applied, current: await readRegions(client, owner, data.businessId) };
    });
  }
}
