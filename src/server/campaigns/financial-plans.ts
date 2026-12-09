import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent, reserveBudgetInTransaction } from "../businesses/store";
import type { DirectFinancialSnapshot } from "../integrations/direct-financials";
import { todayInTimeZone } from "./budget-plan";
import { prepareDirectBudgetRequests, directBudgetPolicy } from "./direct-budget-policy";
import { readPublication, readExperimentPublication } from "./publications";

const inputSchema = z.object({ publicationId: z.uuid(), operationId: z.uuid() }).strict();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const changed = () => new DomainError("Настройки или подключение изменились. Подготовьте расчёт заново.", 409);
type StoredValue<T> = T extends bigint ? string : T extends readonly (infer V)[] ? StoredValue<V>[] : T extends object ? { [K in keyof T]: StoredValue<T[K]> } : T;
type Goal = { id: string; kind: string; provider_id: string; event_name: string | null };
type Snapshot = StoredValue<ReturnType<typeof prepareDirectBudgetRequests>> & {
  version: 1; financials: StoredValue<DirectFinancialSnapshot>; growthReserveKopecks?: string;
  analytics: { counterId: string; timeZone: string; goals: Goal[] };
};
export type DirectBudgetSource = { connectionId: string; connectionVersion: string; clientId: string; currency: "RUB" };
type Context = DirectBudgetSource & {
  publicationId: string; planId: string; businessId: string; sourceHash: string; analyticsHash: string;
  limitKopecks: string; startsOn: string; endsOn: string; name: string; counterId: string; timeZone: string; goals: Goal[];
};
type Stored = {
  id: string; owner_id: string; operation_id: string; publication_id: string; plan_id: string; business_id: string;
  reservation_id: string; reserved_kopecks: string; source_hash: string; analytics_source_hash: string;
  snapshot: Snapshot; created_at: Date; read_finished_at: Date; cancelled_at: Date | null;
};
type State = "awaiting_charges" | "stale" | "cancelled";
function publicView(row: Stored, state: State) {
  return { id: row.id, publicationId: row.publication_id, planId: row.plan_id, businessId: row.business_id,
    reservationId: row.reservation_id, reservedKopecks: row.reserved_kopecks, state, canSpend: false as const,
    snapshot: row.snapshot, checkedAt: row.read_finished_at.toISOString(), createdAt: row.created_at.toISOString() };
}
type View = ReturnType<typeof publicView>;

async function lockOwner(client: PoolClient, owner: string, exclusive = false) {
  if (!(await client.query(`SELECT id FROM "user" WHERE id=$1 FOR ${exclusive ? "UPDATE" : "KEY SHARE"}`, [owner])).rowCount) throw new DomainError("Владелец не найден.", 404);
}

async function context(client: PoolClient, owner: string, publicationId: string, purpose: "draft" | "control" = "draft"): Promise<Context> {
  const publication = (await client.query<{ plan_id: string; business_id: string; draft_id: string; connection_id: string; connection_version: string; client_id: string; source_hash: string }>("SELECT plan_id,business_id,draft_id,connection_id,connection_version,client_id,source_hash FROM campaign_publications WHERE id=$1 AND owner_id=$2", [publicationId, owner])).rows[0];
  if (!publication) throw new DomainError("Подготовка рекламы не найдена.", 404);
  const budget = (await client.query<{ limit_kopecks: string; starts_on: string; ends_on: string }>("SELECT limit_kopecks::text,to_char(starts_on,'YYYY-MM-DD') starts_on,to_char(ends_on,'YYYY-MM-DD') ends_on FROM budget_plans WHERE id=$1 AND owner_id=$2 FOR UPDATE", [publication.plan_id, owner])).rows[0];
  if (!budget) throw changed();
  const business = (await client.query<{ name: string; website: string; analytics_site_version: string }>("SELECT name,website,analytics_site_version FROM businesses WHERE id=$1 AND owner_id=$2 FOR SHARE", [publication.business_id, owner])).rows[0];
  await client.query("SELECT id FROM campaign_drafts WHERE id=$1 AND owner_id=$2 FOR SHARE", [publication.draft_id, owner]);
  const direct = (await client.query<{ currency: string }>("SELECT currency FROM direct_connections WHERE owner_id=$1 AND id=$2 AND publication_version=$3 AND status='connected' AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp()) FOR SHARE", [owner, publication.connection_id, publication.connection_version])).rows[0];
  const analytics = (await client.query<{ id: string; counter_id: string; site: string; time_zone_name: string; permission: string; verified_at: Date; token_expires_at: Date | null; token_hash: string }>(`SELECT id,counter_id::text,site,time_zone_name,permission,verified_at,token_expires_at,
    encode(sha256(convert_to(tokens_envelope,'UTF8')),'hex') token_hash FROM metrika_connections
    WHERE business_id=$1 AND owner_id=$2 AND status='connected' AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp()) FOR SHARE`, [publication.business_id, owner])).rows[0];
  const current = await (purpose === "control" ? readExperimentPublication : readPublication)(client, owner, publicationId);
  if (!business || !direct || direct.currency !== "RUB" || current.state !== "prepared" || current.snapshot.version !== 2) throw changed();
  if (!analytics) throw new DomainError("Подключите действующий счётчик Метрики для этого бизнеса.", 409);
  const goals = (await client.query<Goal>(`SELECT id,kind,provider_id::text,request_input->>'eventName' event_name FROM analytics_operations
    WHERE business_id=$1 AND owner_id=$2 AND source_id=$3 AND target_counter_id=$4 AND website=$5
    AND kind IN ('check_goal','lead_goal') AND state='verified' ORDER BY kind,id`, [publication.business_id, owner, analytics.id, analytics.counter_id, business.website])).rows;
  const analyticsHash = digest({ ...analytics, siteVersion: business.analytics_site_version, website: business.website, goals });
  return {
    publicationId, planId: publication.plan_id, businessId: publication.business_id,
    connectionId: publication.connection_id, connectionVersion: publication.connection_version, clientId: publication.client_id, currency: direct.currency,
    sourceHash: digest({ publicationId, publicationSource: publication.source_hash, connectionVersion: publication.connection_version, analyticsHash }), analyticsHash,
    limitKopecks: budget.limit_kopecks, startsOn: budget.starts_on, endsOn: budget.ends_on, name: business.name,
    counterId: analytics.counter_id, timeZone: analytics.time_zone_name, goals,
  };
}

/** Server-only source for unmoderated drafts; this never grants spending permission. */
async function financialSource(client: PoolClient, owner: string, id: unknown, now: Date, purpose: "draft" | "control") {
  const financialId = z.uuid().parse(id);
  await lockOwner(client, owner, true);
  const identity = (await client.query<{ publication_id: string }>("SELECT publication_id FROM campaign_financial_plans WHERE id=$1 AND owner_id=$2", [financialId, owner])).rows[0];
  if (!identity) throw new DomainError("Расчёт рекламы не найден.", 404);
  const current = await context(client, owner, identity.publication_id, purpose);
  const row = (await client.query<Stored & { state: string; can_spend: boolean }>("SELECT * FROM campaign_financial_plans WHERE id=$1 AND owner_id=$2 FOR UPDATE", [financialId, owner])).rows[0];
  if (!row || row.cancelled_at || row.state !== "awaiting_charges" || row.can_spend ||
      row.source_hash !== current.sourceHash || row.analytics_source_hash !== current.analyticsHash ||
      row.reserved_kopecks !== current.limitKopecks || row.snapshot.version !== 1 ||
      !isDeepStrictEqual(row.snapshot.policy, directBudgetPolicy)) throw changed();
  const today = todayInTimeZone(current.timeZone, now);
  if (today < directBudgetPolicy.reviewedOn || today > directBudgetPolicy.validThrough ||
      (purpose === "draft" ? current.startsOn <= today : current.endsOn < today) || current.endsOn > directBudgetPolicy.validThrough) {
    throw new DomainError("Срок или правила расчёта устарели. Подготовьте новый период.", 409);
  }
  const reservation = await client.query(`SELECT 1 FROM budget_reservations r JOIN budget_plans p ON p.id=r.plan_id
    WHERE r.id=$1 AND r.plan_id=$2 AND r.released_at IS NULL AND r.amount_kopecks=$3
      AND p.owner_id=$4 AND p.limit_kopecks=$3 AND p.reserved_kopecks>=$3 FOR SHARE OF r`,
    [row.reservation_id, current.planId, row.reserved_kopecks, owner]);
  if (!reservation.rowCount || row.snapshot.plan.limitKopecks !== row.reserved_kopecks ||
      row.snapshot.plan.startsOn !== current.startsOn || row.snapshot.plan.endsOn !== current.endsOn ||
      row.snapshot.plan.currency !== "RUB" || row.snapshot.plan.taxBasisPoints !== directBudgetPolicy.vatBasisPoints ||
      row.snapshot.admission.canSpend !== false || row.snapshot.admission.otherCharges !== "unverified" ||
      row.snapshot.analytics.counterId !== current.counterId || row.snapshot.analytics.timeZone !== current.timeZone) throw changed();
  return { financialPlanId: row.id, current, snapshot: row.snapshot };
}

export async function financialDraftSource(client: PoolClient, owner: string, id: unknown, now = new Date()) {
  return financialSource(client, owner, id, now, "draft");
}

/** Current owned source and reservation only; never constitutes permission to spend. */
export async function financialControlSource(client: PoolClient, owner: string, id: unknown, now = new Date()) {
  return financialSource(client, owner, id, now, "control");
}

export class CampaignFinancialPlans {
  private readonly growthReserveBasisPoints: number;
  private readonly now: () => Date;
  private readonly maxReadMs: number;
  constructor(private readonly pool: Pool, private readonly reader?: (owner: string, source: DirectBudgetSource) => Promise<DirectFinancialSnapshot>, options: { now?: () => Date; maxReadMs?: number; growthReserveBasisPoints?: number } = {}) {
    this.growthReserveBasisPoints = options.growthReserveBasisPoints ?? 0;
    if (!Number.isSafeInteger(this.growthReserveBasisPoints) || this.growthReserveBasisPoints < 0 || this.growthReserveBasisPoints > 3000) throw new RangeError("Недопустимая доля резерва для эффективной рекламы");
    this.now = options.now ?? (() => new Date());
    this.maxReadMs = options.maxReadMs ?? 300000;
    if (!Number.isSafeInteger(this.maxReadMs) || this.maxReadMs < 1 || this.maxReadMs > 300000) throw new RangeError("Недопустимый срок чтения финансовых сведений");
  }

  private async view(client: PoolClient, row: Stored): Promise<View> {
    if (row.cancelled_at) return publicView(row, "cancelled");
    try {
      const current = await context(client, row.owner_id, row.publication_id);
      const today = todayInTimeZone(current.timeZone, this.now());
      return publicView(row, current.sourceHash === row.source_hash && current.analyticsHash === row.analytics_source_hash && today <= row.snapshot.policy.validThrough ? "awaiting_charges" : "stale");
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      return publicView(row, "stale");
    }
  }

  async read(owner: string, id: string): Promise<View> {
    z.uuid().parse(id);
    return transaction(this.pool, async client => {
      await lockOwner(client, owner);
      const row = (await client.query<Stored>("SELECT * FROM campaign_financial_plans WHERE id=$1 AND owner_id=$2", [id, owner])).rows[0];
      if (!row) throw new DomainError("Расчёт рекламы не найден.", 404);
      return this.view(client, row);
    });
  }

  async prepare(owner: string, input: unknown, guard?: (client: PoolClient) => Promise<void>): Promise<View> {
    const data = inputSchema.parse(input);
    type Start = { kind: "previous"; view: View } | { kind: "read"; source: Context; startedAt: Date };
    const begin = await transaction<Start>(this.pool, async client => {
      await lockOwner(client, owner);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`financial-plan:${owner}:${data.operationId}`]);
      const previous = (await client.query<Stored>("SELECT * FROM campaign_financial_plans WHERE owner_id=$1 AND operation_id=$2", [owner, data.operationId])).rows[0];
      if (previous) {
        if (previous.publication_id !== data.publicationId) throw changed();
        const view = await this.view(client, previous);
        await guard?.(client);
        return { kind: "previous", view };
      }
      const source = await context(client, owner, data.publicationId);
      await guard?.(client);
      if ((await client.query("SELECT id FROM campaign_financial_plans WHERE plan_id=$1 AND cancelled_at IS NULL", [source.planId])).rowCount) throw new DomainError("За этим бюджетом уже закреплена подготовка рекламы.", 409);
      const startedAt = (await client.query<{ checked_at: Date }>("SELECT clock_timestamp() checked_at")).rows[0]!.checked_at;
      return { kind: "read", source, startedAt };
    });
    if (begin.kind === "previous") return begin.view;
    if (!this.reader) throw new DomainError("Не настроено чтение финансовых сведений Директа.", 503);
    const raw = structuredClone(await this.reader(owner, { connectionId: begin.source.connectionId, connectionVersion: begin.source.connectionVersion, clientId: begin.source.clientId, currency: begin.source.currency }));
    return transaction(this.pool, async client => {
      await lockOwner(client, owner);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`financial-plan:${owner}:${data.operationId}`]);
      const previous = (await client.query<Stored>("SELECT * FROM campaign_financial_plans WHERE owner_id=$1 AND operation_id=$2", [owner, data.operationId])).rows[0];
      if (previous) {
        if (previous.publication_id !== data.publicationId) throw changed();
        const view = await this.view(client, previous);
        await guard?.(client);
        return view;
      }
      const current = await context(client, owner, data.publicationId);
      await guard?.(client);
      if (current.sourceHash !== begin.source.sourceHash || raw.clientId !== current.clientId || raw.currency !== current.currency) throw changed();
      if ((await client.query("SELECT id FROM campaign_financial_plans WHERE plan_id=$1 AND cancelled_at IS NULL", [current.planId])).rowCount) throw new DomainError("За этим бюджетом уже закреплена подготовка рекламы.", 409);
      const finishedAt = (await client.query<{ checked_at: Date }>("SELECT clock_timestamp() checked_at")).rows[0]!.checked_at;
      const elapsed = finishedAt.getTime() - begin.startedAt.getTime();
      if (elapsed < 0 || elapsed > this.maxReadMs) throw new DomainError("Финансовые сведения устарели во время чтения. Повторите подготовку.", 409);
      const input = { limitKopecks: BigInt(current.limitKopecks), startsOn: current.startsOn, endsOn: current.endsOn, today: todayInTimeZone(current.timeZone, this.now()) };
      const settings = { name: current.name, timeZone: current.timeZone, counterId: Number(current.counterId) };
      let prepared = prepareDirectBudgetRequests(raw, input, settings), growthReserveKopecks = 0n;
      if (this.growthReserveBasisPoints > 0) {
        const candidate = input.limitKopecks * BigInt(10000 - this.growthReserveBasisPoints) / 10000n;
        const minimumGross = (prepared.constraints.minimumNetKopecks * BigInt(10000 + prepared.policy.vatBasisPoints) + 9999n) / 10000n;
        if (candidate >= minimumGross * BigInt(prepared.plan.allocations.length)) {
          prepared = prepareDirectBudgetRequests(raw, { ...input, limitKopecks: candidate }, settings);
          growthReserveKopecks = input.limitKopecks - candidate;
          prepared = { ...prepared, plan: { ...prepared.plan, limitKopecks: input.limitKopecks, unallocatedKopecks: prepared.plan.unallocatedKopecks + growthReserveKopecks } };
        }
      }
      const snapshot: Snapshot = JSON.parse(JSON.stringify({ version: 1, financials: raw, ...prepared, growthReserveKopecks, analytics: { counterId: current.counterId, timeZone: current.timeZone, goals: current.goals } }, (_key, value) => typeof value === "bigint" ? value.toString() : value));
      const id = randomUUID(), reservationId = randomUUID();
      await reserveBudgetInTransaction(client, owner, current.planId, reservationId, BigInt(current.limitKopecks));
      const row = (await client.query<Stored>(`INSERT INTO campaign_financial_plans(id,owner_id,operation_id,publication_id,plan_id,business_id,reservation_id,reserved_kopecks,source_hash,analytics_source_hash,connection_id,connection_version,client_id,snapshot,read_started_at,read_finished_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`, [id, owner, data.operationId, current.publicationId, current.planId, current.businessId, reservationId, current.limitKopecks, current.sourceHash, current.analyticsHash, current.connectionId, current.connectionVersion, current.clientId, JSON.stringify(snapshot), begin.startedAt, finishedAt])).rows[0]!;
      await recordEvent(client, owner, current.businessId, `financial:prepared:${data.operationId}`, "campaign_financial_plan_prepared", "Расчёт сохранён, весь бюджет периода закреплён за подготовкой. Это не списание. Условия оплаты ещё проверяются, показы не разрешены.", { financialPlanId: id, publicationId: current.publicationId, reservationId, reservedKopecks: current.limitKopecks });
      await guard?.(client);
      return publicView(row, "awaiting_charges");
    });
  }

  async cancel(owner: string, id: string): Promise<View> {
    z.uuid().parse(id);
    return transaction(this.pool, async client => {
      // Excludes journal prepare/dispatch transactions before looking for any execution.
      await lockOwner(client, owner, true);
      const row = (await client.query<Stored>("SELECT * FROM campaign_financial_plans WHERE id=$1 AND owner_id=$2", [id, owner])).rows[0];
      if (!row) throw new DomainError("Расчёт рекламы не найден.", 404);
      if (row.cancelled_at) return publicView(row, "cancelled");
      await client.query("SELECT id FROM budget_plans WHERE id=$1 AND owner_id=$2 FOR UPDATE", [row.plan_id, owner]);
      if ((await client.query("SELECT id FROM campaign_executions WHERE publication_id=$1", [row.publication_id])).rowCount) throw new DomainError("Подготовка уже передана исполнителю. Сначала нужна отмена и сверка с Директом; резерв пока сохраняется.", 409);
      if (!(await client.query("UPDATE budget_reservations SET released_at=clock_timestamp() WHERE id=$1 AND plan_id=$2 AND released_at IS NULL RETURNING id", [row.reservation_id, row.plan_id])).rowCount) throw changed();
      if (!(await client.query("UPDATE budget_plans SET reserved_kopecks=reserved_kopecks-$3 WHERE id=$1 AND owner_id=$2 AND reserved_kopecks>=$3 RETURNING id", [row.plan_id, owner, row.reserved_kopecks])).rowCount) throw changed();
      const cancelled = (await client.query<Stored>("UPDATE campaign_financial_plans SET cancelled_at=clock_timestamp() WHERE id=$1 RETURNING *", [id])).rows[0]!;
      await recordEvent(client, owner, row.business_id, `financial:cancelled:${id}`, "campaign_financial_plan_cancelled", "Подготовка расчёта отменена до передачи исполнителю. Закреплённый бюджет освобождён; списания денег не было.", { financialPlanId: id, reservationId: row.reservation_id, amountKopecks: row.reserved_kopecks });
      return publicView(cancelled, "cancelled");
    });
  }
}
