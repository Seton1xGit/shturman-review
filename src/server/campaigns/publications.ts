import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import type { DraftCopy } from "./drafts";
import { responsiveAdRequest } from "./responsive-ad";
import type { DirectRegion } from "../integrations/direct-prerequisites";

const inputSchema = z.object({ draftId: z.uuid(), expectedRevision: z.number().int().positive().max(2147483647), connectionId: z.uuid(), operationId: z.uuid() }).strict();
const blockers = ["geography", "financial_rules", "analytics", "advertiser_details", "spending_approval"] as const;
type Database = Pool | PoolClient;
type Context = {
  plan_id: string; business_id: string; limit_kopecks: string; starts_on: string; ends_on: string; plan_status: string;
  name: string; services: string; city: string; website: string; offer: string;
  draft_revision: number; draft_status: string; copy: DraftCopy;
  connection_id: string | null; client_id: string | null; currency: string | null; account_type: string | null; login: string | null;
  connection_version: string | null; connection_hash: string | null; connection_status: string | null; token_valid: boolean;
  region_revision: number | null; regions: DirectRegion[] | null; regions_verified: boolean;
};
export type PublicationSnapshot = {
  business: { name: string; services: string; city: string; website: string; offer: string };
  draft: { revision: number; copy: DraftCopy };
  budget: { limitKopecks: string; startsOn: string; endsOn: string; currency: "RUB" };
} & ({ version: 1; geography?: never } | { version: 2; geography: { revision: number; regions: DirectRegion[] } });
type Stored = {
  id: string; operation_id: string; owner_id: string; plan_id: string; business_id: string; draft_id: string; draft_revision: number;
  connection_id: string; connection_version: string; client_id: string; connection_source_hash: string; source_hash: string; snapshot: PublicationSnapshot; state: "prepared"; created_at: Date;
};
export type CampaignPublication = {
  id: string; businessId: string; planId: string; draftId: string; draftRevision: number; connectionId: string; clientId: string;
  state: "prepared" | "stale"; canSpend: false; blockers: (typeof blockers)[number][]; snapshot: PublicationSnapshot; createdAt: string;
};

async function context(database: Database, owner: string, draftId: string): Promise<Context | undefined> {
  return (await database.query<Context>(`SELECT bp.id plan_id,bp.business_id,bp.limit_kopecks::text,
    to_char(bp.starts_on,'YYYY-MM-DD') starts_on,to_char(bp.ends_on,'YYYY-MM-DD') ends_on,bp.status plan_status,
    b.name,b.services,b.city,b.website,b.offer,d.revision draft_revision,d.status draft_status,d.copy,
    c.id connection_id,c.publication_version connection_version,c.client_id,c.currency,c.account_type,c.login,c.status connection_status,
    encode(sha256(convert_to(c.tokens_envelope,'UTF8')),'hex') connection_hash,
    r.revision region_revision,r.regions,COALESCE(r.connection_version=c.publication_version,false) regions_verified,
    COALESCE(c.status='connected' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp()),false) token_valid
    FROM campaign_drafts d JOIN budget_plans bp ON bp.id=d.plan_id AND bp.owner_id=d.owner_id
    JOIN businesses b ON b.id=d.business_id AND b.owner_id=d.owner_id
    LEFT JOIN direct_connections c ON c.owner_id=d.owner_id
    LEFT JOIN business_direct_regions r ON r.business_id=b.id AND r.owner_id=b.owner_id WHERE d.id=$1 AND d.owner_id=$2`, [draftId, owner])).rows[0];
}

function snapshotOf(row: Context): PublicationSnapshot {
  const ad = responsiveAdRequest({ groupId: 1, ...row.copy }).Ads[0]!.ResponsiveAd;
  return {
    ...(row.regions_verified && row.region_revision && row.regions?.length ? { version: 2 as const, geography: { revision: row.region_revision, regions: row.regions } } : { version: 1 as const }),
    business: { name: row.name, services: row.services, city: row.city, website: row.website, offer: row.offer },
    draft: { revision: row.draft_revision, copy: { titles: ad.Titles, texts: ad.Texts, href: ad.Href } },
    budget: { limitKopecks: row.limit_kopecks, startsOn: row.starts_on, endsOn: row.ends_on, currency: "RUB" },
  };
}

function fingerprint(row: Context, snapshot: PublicationSnapshot): string {
  return createHash("sha256").update(JSON.stringify({ snapshot, connection: {
    id: row.connection_id, version: row.connection_version, clientId: row.client_id, currency: row.currency, type: row.account_type, login: row.login, tokenHash: row.connection_hash,
  } })).digest("hex");
}

function eligible(row: Context | undefined, revision: number, connectionId: string, allowedPlanStatuses: readonly string[] = ["draft"]): row is Context {
  return !!row && allowedPlanStatuses.includes(row.plan_status) && row.draft_status === "approved" && row.draft_revision === revision &&
    row.connection_id === connectionId && row.connection_status === "connected" && row.token_valid && !!row.connection_hash &&
    row.currency === "RUB" && !!row.client_id && /^[1-9]\d{0,15}$/.test(row.client_id) && ["CLIENT", "SUBCLIENT"].includes(row.account_type ?? "");
}

function publicView(row: Stored, state: CampaignPublication["state"]): CampaignPublication {
  return { id: row.id, businessId: row.business_id, planId: row.plan_id, draftId: row.draft_id, draftRevision: row.draft_revision,
    connectionId: row.connection_id, clientId: row.client_id, state, canSpend: false, blockers: blockers.filter(blocker => blocker !== "geography" || row.snapshot.version !== 2), snapshot: row.snapshot, createdAt: row.created_at.toISOString() };
}

async function currentView(database: Database, row: Stored, allowedPlanStatuses: readonly string[] = ["draft"]): Promise<CampaignPublication> {
  const current = await context(database, row.owner_id, row.draft_id);
  if (eligible(current, row.draft_revision, row.connection_id, allowedPlanStatuses)) {
    try { if (fingerprint(current, snapshotOf(current)) === row.source_hash) return publicView(row, "prepared"); }
    catch (error) { if (!(error instanceof DomainError)) throw error; }
  }
  return publicView(row, "stale");
}

export async function readPublication(pool: Database, owner: string, id: string): Promise<CampaignPublication> {
  const result = await pool.query<Stored>("SELECT * FROM campaign_publications WHERE id=$1 AND owner_id=$2", [z.uuid().parse(id), owner]);
  const row = result.rows[0];
  if (!row) throw new DomainError("Подготовка рекламы не найдена.", 404);
  return currentView(pool, row);
}

// Planning may inspect an existing campaign without granting creation or spending rights.
export async function readExperimentPublication(pool: Database, owner: string, id: string): Promise<CampaignPublication> {
  const result = await pool.query<Stored>("SELECT * FROM campaign_publications WHERE id=$1 AND owner_id=$2", [z.uuid().parse(id), owner]);
  const row = result.rows[0];
  if (!row) throw new DomainError("Подготовка рекламы не найдена.", 404);
  return currentView(pool, row, ["draft", "active", "paused"]);
}

/** Reuses publication validation. The caller must lock its owner, budget and source rows first. */
export async function publicationPreparationSource(database: Database, owner: string, draftId: string, revision: number) {
  const current = await context(database, owner, draftId);
  if (!current?.connection_id || !eligible(current, revision, current.connection_id)) {
    throw new DomainError("Подтвердите текст объявления, подключение Директа и сохранённый бюджет.", 409);
  }
  const snapshot = snapshotOf(current);
  if (snapshot.version !== 2) throw new DomainError("Выберите и сохраните город показа рекламы.", 409);
  return { planId: current.plan_id, businessId: current.business_id, draftId, draftRevision: current.draft_revision,
    connectionId: current.connection_id, connectionVersion: current.connection_version!,
    sourceHash: fingerprint(current, snapshot), snapshot };
}

/** Persist an immutable, blocked preparation. No provider calls, jobs or reserves. */
export async function preparePublication(pool: Pool, owner: string, input: unknown, guard?: (client: PoolClient) => Promise<void>): Promise<CampaignPublication> {
  const data = inputSchema.parse(input);
  return transaction(pool, async client => {
    // Compatible with connection changes (owner first) and draft edits (plan first).
    if (!(await client.query('SELECT id FROM "user" WHERE id=$1 FOR KEY SHARE', [owner])).rowCount) throw new DomainError("Владелец не найден.", 404);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`campaign-publication:${owner}:${data.operationId}`]);
    const previous = (await client.query<Stored>("SELECT * FROM campaign_publications WHERE owner_id=$1 AND operation_id=$2", [owner, data.operationId])).rows[0];
    if (previous) {
      if (previous.draft_id !== data.draftId || previous.draft_revision !== data.expectedRevision || previous.connection_id !== data.connectionId) throw new DomainError("Этот номер операции уже использован с другими параметрами.", 409);
      await guard?.(client);
      return currentView(client, previous);
    }
    const draft = (await client.query<{ plan_id: string }>("SELECT plan_id FROM campaign_drafts WHERE id=$1 AND owner_id=$2", [data.draftId, owner])).rows[0];
    if (!draft) throw new DomainError("Черновик не найден.", 404);
    const plan = (await client.query<{ business_id: string }>("SELECT business_id FROM budget_plans WHERE id=$1 AND owner_id=$2 FOR UPDATE", [draft.plan_id, owner])).rows[0];
    if (!plan) throw new DomainError("Бюджет не найден.", 404);
    await client.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR SHARE", [plan.business_id, owner]);
    await client.query("SELECT id FROM campaign_drafts WHERE id=$1 AND plan_id=$2 AND owner_id=$3 FOR UPDATE", [data.draftId, draft.plan_id, owner]);
    await client.query("SELECT id FROM direct_connections WHERE owner_id=$1 FOR UPDATE", [owner]);
    const current = await context(client, owner, data.draftId);
    if (!eligible(current, data.expectedRevision, data.connectionId)) throw new DomainError("Изменились черновик, бюджет или подключение кабинета. Проверьте подготовку заново.", 409);
    await guard?.(client);
    const snapshot = snapshotOf(current), hash = fingerprint(current, snapshot);
    if ((await client.query("SELECT id FROM campaign_publications WHERE draft_id=$1 AND draft_revision=$2 AND source_hash=$3", [data.draftId, data.expectedRevision, hash])).rowCount) throw new DomainError("Для этой версии уже сохранена подготовка рекламы.", 409);
    const row = (await client.query<Stored>(`INSERT INTO campaign_publications(id,operation_id,owner_id,plan_id,business_id,draft_id,draft_revision,connection_id,client_id,connection_source_hash,source_hash,snapshot,connection_version)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`, [randomUUID(), data.operationId, owner, current.plan_id, current.business_id, data.draftId, data.expectedRevision, current.connection_id, current.client_id, current.connection_hash, hash, JSON.stringify(snapshot), current.connection_version])).rows[0]!;
    await recordEvent(client, owner, row.business_id, `publication:prepared:${row.id}`, "campaign_publication_prepared", "Подготовка создания рекламы сохранена. В Яндекс реклама не отправлена, деньги не зарезервированы. Требуется проверка условий запуска.", { publicationId: row.id, draftId: row.draft_id, revision: row.draft_revision });
    await guard?.(client);
    return publicView(row, "prepared");
  });
}
