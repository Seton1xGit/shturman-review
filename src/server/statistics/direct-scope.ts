import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";

type Header = {
  business_id: string;
  connection_id: string | null;
  connection_version: string | null;
  client_id: string | null;
  currency: string | null;
  status: string | null;
  expired: boolean;
};
type Step = {
  step_id: string;
  client_id: string;
  state: string;
  provider_id: string | null;
  dispatch_id: string | null;
  observations_pending: boolean;
  verification: unknown;
};
type Reason = "direct_disconnected" | "direct_expired" | "invalid_connection" | "unsupported_currency" |
  "unresolved_campaigns" | "different_account" | "inventory_limit";
const proofSchema = z.union([
  z.object({ id: z.number().int().positive().safe(), matchesRequest: z.literal(true),
    state: z.enum(["OFF", "ON", "SUSPENDED", "ENDED", "ARCHIVED"]) }).strict(),
  z.object({ id: z.number().int().positive().safe(), matchesRequest: z.literal(true),
    state: z.literal("OFF"), status: z.literal("DRAFT") }).strict(),
]);

export class DirectStatisticsScope {
  constructor(private readonly pool: Pool) {}

  async read(owner: string, businessId: unknown) {
    const parsed = z.uuid().safeParse(businessId);
    if (!parsed.success) throw new DomainError("Нужен выбранный бизнес.");
    return transaction(this.pool, async client => {
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      return this.readInTransaction(client, owner, parsed.data);
    });
  }

  async readInTransaction(client: PoolClient, owner: string, businessId: unknown) {
    const parsed = z.uuid().safeParse(businessId);
    if (!parsed.success) throw new DomainError("Нужен выбранный бизнес.");
    const header = (await client.query<Header>(
      "SELECT b.id AS business_id,c.id AS connection_id,c.publication_version AS connection_version,c.client_id,c.currency,c.status,(c.token_expires_at IS NOT NULL AND c.token_expires_at<=transaction_timestamp()) AS expired FROM businesses b LEFT JOIN direct_connections c ON c.owner_id=b.owner_id WHERE b.owner_id=$1 AND b.id=$2",
      [owner, parsed.data],
    )).rows[0];
    if (!header) throw new DomainError("Бизнес не найден.", 404);
    const rows = (await client.query<Step>(
      "SELECT s.id AS step_id,p.client_id,s.state,s.provider_id::text,s.dispatch_id,s.observations_pending,s.verification FROM campaign_publications p JOIN campaign_executions e ON e.publication_id=p.id AND e.owner_id=p.owner_id JOIN campaign_execution_steps s ON s.execution_id=e.id WHERE p.owner_id=$1 AND p.business_id=$2 AND s.kind='create_campaign' ORDER BY s.id LIMIT 10001",
      [owner, header.business_id],
    )).rows;
    const reasons = new Set<Reason>();
    if (!header.connection_id || header.status !== "connected") reasons.add("direct_disconnected");
    else if (header.expired) reasons.add("direct_expired");
    if (header.connection_id && (!header.client_id || !/^[1-9][0-9]{0,15}$/.test(header.client_id) || !header.connection_version)) reasons.add("invalid_connection");
    if (header.connection_id && header.currency !== "RUB") reasons.add("unsupported_currency");
    if (rows.length > 10000) reasons.add("inventory_limit");
    const ids = new Set<number>();
    for (const row of rows) {
      if (row.observations_pending) { reasons.add("unresolved_campaigns"); continue; }
      if (["prepared", "cancelled"].includes(row.state) && row.dispatch_id === null && row.provider_id === null) continue;
      if (row.state === "rejected" && row.provider_id === null) continue;
      if (row.state !== "verified" || row.dispatch_id === null || row.provider_id === null || !/^[1-9][0-9]*$/.test(row.provider_id) || BigInt(row.provider_id) > BigInt(Number.MAX_SAFE_INTEGER)) {
        reasons.add("unresolved_campaigns"); continue;
      }
      const proof = proofSchema.safeParse(row.verification);
      const id = Number(row.provider_id);
      if (!proof.success || proof.data.id !== id) { reasons.add("unresolved_campaigns"); continue; }
      if (row.client_id !== header.client_id) { reasons.add("different_account"); continue; }
      ids.add(id);
    }
    const state: "blocked" | "empty" | "ready" = reasons.size ? "blocked" : ids.size ? "ready" : "empty";
    const connection = header.connection_id && header.connection_version && header.client_id && header.currency === "RUB" && header.status === "connected" && !header.expired && !reasons.has("invalid_connection")
      ? { connectionId: header.connection_id, connectionVersion: header.connection_version, clientId: header.client_id, currency: "RUB" as const }
      : null;
    return {
      businessId: header.business_id, state, connection,
      campaignIds: state === "ready" ? [...ids].sort((a, b) => a - b) : [],
      reasons: [...reasons].sort(), canReadReport: state === "ready",
      sourceHash: createHash("sha256").update(JSON.stringify({ owner, header, rows })).digest("hex"),
    };
  }
}
