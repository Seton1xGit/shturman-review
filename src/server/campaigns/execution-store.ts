import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { draftGroupSchema } from "../integrations/direct-group-inventory";
import { draftAdSchema } from "../integrations/direct-ad-inventory";
import { adIdSchema, publicAdId } from "../integrations/direct-identifiers";
import { targetingUpdateSchema } from "../integrations/direct-targeting";
import { responsiveAdRequest } from "./responsive-ad";
import { recordEvent } from "../businesses/store";
import { readPublication } from "./publications";
import { financialDraftSource } from "./financial-plans";

const uuid = z.uuid(), providerId = z.number().int().positive().safe();
const date = z.iso.date();
const period = z.object({ SpendLimit: providerId, StartDate: date, EndDate: date, AutoContinue: z.literal("NO") }).strict();
const strategy = z.union([
  z.object({ BiddingStrategyType: z.literal("SERVING_OFF") }).strict(),
  z.object({ BiddingStrategyType: z.literal("WB_MAXIMUM_CLICKS"), WbMaximumClicks: z.object({ CustomPeriodBudget: period }).strict() }).strict(),
]);
const campaign = z.object({
  Name: z.string().trim().min(2).max(255).refine(value => !/[\x00-\x1f\x7f]/.test(value)), StartDate: date, EndDate: date, TimeZone: z.string().min(1).max(100),
  UnifiedCampaign: z.object({
    BiddingStrategy: z.object({ Search: strategy, Network: strategy }).strict(),
    CounterIds: z.object({ Items: z.array(providerId.max(2147483647)).min(1).max(10) }).strict(),
    AttributionModel: z.literal("AUTO"),
    Settings: z.array(z.object({ Option: z.enum(["ADD_METRICA_TAG", "ENABLE_SITE_MONITORING", "ALTERNATIVE_TEXTS_ENABLED"]), Value: z.enum(["YES", "NO"]) }).strict()).max(3),
  }).strict(),
}).strict();
export type ExecutionCampaign = z.infer<typeof campaign>;
export const executionCampaignSchema = campaign;
const startSchema = z.object({ publicationId: uuid, operationId: uuid, campaigns: z.array(z.object({ channel: z.enum(["search", "network"]), request: z.object({ Campaigns: z.tuple([campaign]) }).strict() }).strict()).min(1).max(2) }).strict();
const observationSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("applied"), id: adIdSchema }).strict(),
  z.object({ status: z.literal("rejected"), codes: z.array(z.number().int().safe()).min(1).max(20) }).strict(),
  z.object({ status: z.literal("unknown") }).strict(),
]);
type Observation = z.infer<typeof observationSchema>;
type Run = { id: string; owner_id: string; publication_id: string; source_hash: string; connection_id: string; connection_version: string; request_hash: string; lease_token: string | null; lease_valid: boolean; cancel_requested: boolean; active: boolean; mode: "technical" | "financial_drafts"; financial_plan_id: string | null };
type Step = { id: string; execution_id: string; channel: "search" | "network"; ordinal: number; kind: "create_campaign" | "suspend_campaign" | "create_draft_group" | "configure_autotargeting" | "create_draft_ad"; marker: string; params: Record<string, unknown> | null; params_hash: string | null; state: "prepared" | "dispatch_possible" | "applied" | "rejected" | "unknown" | "verified" | "cancelled"; dispatch_id: string | null; provider_id: string | null; observations_pending: boolean; verification: Record<string, unknown> | null };
type Database = Pool | PoolClient;
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const conflict = () => new DomainError("Состояние создания рекламы изменилось. Нужна повторная проверка.", 409);
async function run(database: Database, owner: string, id: string, lock = false): Promise<Run> {
  if (lock) await database.query('SELECT id FROM "user" WHERE id=$1 FOR KEY SHARE', [owner]);
  const row = (await database.query<Run>(`SELECT *,COALESCE(lease_until>clock_timestamp(),false) lease_valid FROM campaign_executions WHERE id=$1 AND owner_id=$2${lock ? " FOR UPDATE" : ""}`, [uuid.parse(id), owner])).rows[0];
  if (!row) throw new DomainError("Создание рекламы не найдено.", 404);
  return row;
}
async function step(database: Database, executionId: string, id: string): Promise<Step> {
  const row = (await database.query<Step>("SELECT * FROM campaign_execution_steps WHERE id=$1 AND execution_id=$2 FOR UPDATE", [uuid.parse(id), executionId])).rows[0];
  if (!row) throw new DomainError("Шаг создания не найден.", 404);
  return row;
}
function lease(row: Run, token: string) { if (!row.lease_valid || row.lease_token !== uuid.parse(token)) throw conflict(); }

/** Internal journal only. It does not grant financial approval or perform network calls. */
export class CampaignExecutionStore {
  constructor(private readonly pool: Pool, private readonly guard?: (client: PoolClient) => Promise<void>) {}

  private async source(client: PoolClient, owner: string, publicationId: string, financialPlanId: string | null = null) {
    const financial = financialPlanId ? await financialDraftSource(client, owner, financialPlanId) : null;
    if (financial && financial.current.publicationId !== publicationId) throw conflict();
    await client.query('SELECT id FROM "user" WHERE id=$1 FOR KEY SHARE', [owner]);
    const row = (await client.query<{ plan_id: string; business_id: string; draft_id: string; connection_id: string; connection_version: string; source_hash: string }>("SELECT plan_id,business_id,draft_id,connection_id,connection_version,source_hash FROM campaign_publications WHERE id=$1 AND owner_id=$2", [publicationId, owner])).rows[0];
    if (!row) throw new DomainError("Подготовка рекламы не найдена.", 404);
    await client.query("SELECT id FROM budget_plans WHERE id=$1 AND owner_id=$2 FOR UPDATE", [row.plan_id, owner]);
    await client.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR SHARE", [row.business_id, owner]);
    await client.query("SELECT id FROM campaign_drafts WHERE id=$1 AND owner_id=$2 FOR SHARE", [row.draft_id, owner]);
    const connection = (await client.query<{ id: string }>("SELECT id FROM direct_connections WHERE owner_id=$1 AND id=$2 AND publication_version=$3 AND status='connected' AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp()) FOR SHARE", [owner, row.connection_id, row.connection_version])).rows[0];
    return { ...row, financial, connectionValid: !!connection, publication: await readPublication(client, owner, publicationId) };
  }

  async read(owner: string, id: string) {
    const row = await run(this.pool, owner, id);
    const rows = await this.pool.query<Step>("SELECT * FROM campaign_execution_steps WHERE execution_id=$1 ORDER BY ordinal", [row.id]);
    return { id: row.id, publicationId: row.publication_id, cancelRequested: row.cancel_requested, canSpend: false as const, steps: rows.rows.map(item => ({ id: item.id, channel: item.channel, kind: item.kind, state: item.state, needsReconciliation: item.observations_pending || ["dispatch_possible", "applied", "unknown"].includes(item.state), providerId: item.provider_id === null ? null : item.kind === "create_draft_ad" ? publicAdId(item.provider_id) : Number(item.provider_id) })) };
  }

  async prepare(owner: string, input: unknown) {
    const data = startSchema.parse(input);
    data.campaigns.sort((a,b) => a.channel.localeCompare(b.channel));
    if (new Set(data.campaigns.map(item => item.channel)).size !== data.campaigns.length) throw conflict();
    for (const item of data.campaigns) {
      const c = item.request.Campaigns[0], strategies = c.UnifiedCampaign.BiddingStrategy;
      const enabled = item.channel === "search" ? strategies.Search : strategies.Network;
      const disabled = item.channel === "search" ? strategies.Network : strategies.Search;
      if (enabled.BiddingStrategyType !== "WB_MAXIMUM_CLICKS" || disabled.BiddingStrategyType !== "SERVING_OFF" || enabled.WbMaximumClicks.CustomPeriodBudget.StartDate !== c.StartDate || enabled.WbMaximumClicks.CustomPeriodBudget.EndDate !== c.EndDate || c.StartDate > c.EndDate) throw conflict();
    }
    const hash = digest({ publicationId: data.publicationId, campaigns: data.campaigns });
    const id = await transaction(this.pool, async client => {
      const current = await this.source(client, owner, data.publicationId);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`execution:${owner}:${data.operationId}`]);
      const previous = (await client.query<Run>("SELECT * FROM campaign_executions WHERE owner_id=$1 AND operation_id=$2", [owner, data.operationId])).rows[0];
      if (previous) { if (previous.publication_id !== data.publicationId || previous.request_hash !== hash) throw conflict(); return previous.id; }
      if (!current.connectionValid || current.publication.state !== "prepared" || current.publication.snapshot.version !== 2) throw conflict();
      if ((await client.query("SELECT id FROM campaign_executions WHERE publication_id=$1 AND active", [data.publicationId])).rowCount) throw conflict();
      const executionId = randomUUID();
      await client.query("INSERT INTO campaign_executions(id,owner_id,publication_id,operation_id,source_hash,connection_id,connection_version,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [executionId, owner, data.publicationId, data.operationId, current.source_hash, current.connection_id, current.connection_version, hash]);
      for (const [index, item] of data.campaigns.entries()) {
        const c = item.request.Campaigns[0];
        const marker = `${c.Name.slice(0,180)} · sht:${executionId}:${item.channel}`;
        const params = { Campaigns: [{ ...c, Name: marker }] };
        for (const [offset, kind] of ["create_campaign", "suspend_campaign"].entries()) await client.query("INSERT INTO campaign_execution_steps(id,execution_id,ordinal,channel,kind,marker,params,params_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [randomUUID(), executionId, index * 2 + offset, item.channel, kind, marker, offset === 0 ? JSON.stringify(params) : null, offset === 0 ? digest(params) : null]);
      }
      await recordEvent(client, owner, current.business_id, `execution:prepared:${executionId}`, "campaign_execution_prepared", "Шаги создания рекламы сохранены. Запросы в Директ ещё не отправлены, расход не разрешён.", { executionId });
      return executionId;
    });
    return this.read(owner, id);
  }

  async prepareFinancialDrafts(owner: string, input: unknown) {
    const data = z.object({ financialPlanId: uuid, operationId: uuid }).strict().parse(input);
    const id = await transaction(this.pool, async client => {
      if (!(await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [owner])).rowCount) throw new DomainError("Владелец не найден.", 404);
      const previous = (await client.query<Run>("SELECT * FROM campaign_executions WHERE owner_id=$1 AND operation_id=$2", [owner, data.operationId])).rows[0];
      if (previous) {
        if (previous.mode !== "financial_drafts" || previous.financial_plan_id !== data.financialPlanId) throw conflict();
        if (this.guard) {
          await this.source(client, owner, previous.publication_id, previous.financial_plan_id);
          await this.guard(client);
        }
        return previous.id;
      }
      const financial = await financialDraftSource(client, owner, data.financialPlanId);
      const { current, snapshot } = financial;
      const parsed = startSchema.safeParse({ publicationId: current.publicationId, operationId: data.operationId,
        campaigns: snapshot.plan.allocations.map((part, index) => ({ channel: part.channel, request: snapshot.requests[index] })) });
      if (!parsed.success || snapshot.requests.length !== snapshot.plan.allocations.length) throw conflict();
      const campaigns = parsed.data.campaigns;
      if (new Set(campaigns.map(item => item.channel)).size !== campaigns.length) throw conflict();
      for (const [index, item] of campaigns.entries()) {
        const c = item.request.Campaigns[0], part = snapshot.plan.allocations[index]!;
        const enabled = item.channel === "search" ? c.UnifiedCampaign.BiddingStrategy.Search : c.UnifiedCampaign.BiddingStrategy.Network;
        const disabled = item.channel === "search" ? c.UnifiedCampaign.BiddingStrategy.Network : c.UnifiedCampaign.BiddingStrategy.Search;
        if (!/^[1-9][0-9]*$/.test(part.netKopecks) || enabled.BiddingStrategyType !== "WB_MAXIMUM_CLICKS" ||
            disabled.BiddingStrategyType !== "SERVING_OFF" || !("WbMaximumClicks" in enabled) ||
            BigInt(enabled.WbMaximumClicks.CustomPeriodBudget.SpendLimit) !== BigInt(part.netKopecks) * 10000n ||
            c.StartDate !== current.startsOn || c.EndDate !== current.endsOn || c.TimeZone !== current.timeZone ||
            enabled.WbMaximumClicks.CustomPeriodBudget.StartDate !== current.startsOn ||
            enabled.WbMaximumClicks.CustomPeriodBudget.EndDate !== current.endsOn ||
            JSON.stringify(c.UnifiedCampaign.CounterIds.Items) !== JSON.stringify([Number(current.counterId)])) throw conflict();
      }
      const source = await this.source(client, owner, current.publicationId);
      await this.guard?.(client);
      if ((await client.query("SELECT id FROM campaign_executions WHERE publication_id=$1 AND active", [current.publicationId])).rowCount) throw conflict();
      const executionId = randomUUID();
      const ordered = campaigns.sort((a, b) => a.channel.localeCompare(b.channel));
      const hash = digest({ mode: "financial_drafts", financialPlanId: data.financialPlanId, publicationId: current.publicationId, campaigns: ordered });
      await client.query(`INSERT INTO campaign_executions(id,owner_id,publication_id,operation_id,source_hash,connection_id,connection_version,request_hash,mode,financial_plan_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'financial_drafts',$9)`,
        [executionId, owner, current.publicationId, data.operationId, source.source_hash, source.connection_id, source.connection_version, hash, data.financialPlanId]);
      for (const [index, item] of ordered.entries()) {
        const c = item.request.Campaigns[0], marker = `${c.Name.slice(0,180)} · sht:${executionId}:${item.channel}`;
        const params = { Campaigns: [{ ...c, Name: marker }] };
        await client.query("INSERT INTO campaign_execution_steps(id,execution_id,ordinal,channel,kind,marker,params,params_hash) VALUES($1,$2,$3,$4,'create_campaign',$5,$6,$7)",
          [randomUUID(), executionId, index, item.channel, marker, JSON.stringify(params), digest(params)]);
      }
      await recordEvent(client, owner, current.businessId, `execution:prepared:${executionId}`, "campaign_execution_prepared",
        "Шаги подготовки черновиков сохранены из проверенного расчёта. Используется прежний резерв; модерация и показы не разрешены.",
        { executionId, financialPlanId: data.financialPlanId });
      await this.guard?.(client);
      return executionId;
    });
    return this.read(owner, id);
  }

  private async draftStopPolicy(client: PoolClient, current: Run, rows: Step[], channel: "search" | "network") {
    const stop = rows.find(value => value.channel === channel && value.kind === "suspend_campaign");
    if (current.mode === "financial_drafts") {
      const parent = rows.find(value => value.channel === channel && value.kind === "create_campaign");
      if (stop || parent?.verification?.state !== "OFF" || parent.verification.status !== "DRAFT") throw conflict();
      return;
    }
    if (stop?.state !== "rejected" || stop.observations_pending) throw conflict();
    const failures = (await client.query<{ result: Observation }>("SELECT result FROM campaign_execution_observations WHERE step_id=$1", [stop.id])).rows.map(row => observationSchema.parse(row.result));
    if (!failures.length || failures.some(result => result.status !== "rejected" || !result.codes.includes(8300))) throw conflict();
  }

  async financialDraftManifest(owner: string, id: string, token: string) {
    return transaction(this.pool, client => this.manifest(client, owner, id, token));
  }

  private async manifest(client: PoolClient, owner: string, id: string, token: string) {
    const identity = await run(client, owner, id);
    if (identity.mode !== "financial_drafts" || !identity.financial_plan_id) throw conflict();
    const source = await this.source(client, owner, identity.publication_id, identity.financial_plan_id);
    await this.guard?.(client);
    const current = await run(client, owner, id, true); lease(current, token);
    if (current.cancel_requested || !current.active || !source.financial) throw conflict();
    const rows = (await client.query<Step>("SELECT * FROM campaign_execution_steps WHERE execution_id=$1 ORDER BY ordinal FOR SHARE", [id])).rows;
    const channels = source.financial.snapshot.plan.allocations.map(part => part.channel).sort();
    const kinds = ["create_campaign", "create_draft_group", "configure_autotargeting", "create_draft_ad"];
    if (rows.length !== channels.length * kinds.length || rows.some(item => item.state !== "verified" || item.observations_pending || !item.provider_id ||
        !channels.includes(item.channel) || !kinds.includes(item.kind))) throw conflict();
    for (const channel of channels) {
      if (kinds.some(kind => rows.filter(item => item.channel === channel && item.kind === kind).length !== 1)) throw conflict();
      await this.draftStopPolicy(client, current, rows, channel);
    }
    return { financialPlanId: current.financial_plan_id!, channels,
      adStepIds: rows.filter(item => item.kind === "create_draft_ad").map(item => item.id),
      signature: digest(rows.map(item => ({ id: item.id, providerId: item.provider_id, paramsHash: item.params_hash, verification: item.verification }))) };
  }

  /** Keeps verified steps locked through the queue's guarded completion transaction. */
  async finishFinancialDrafts(owner: string, id: string, token: string, signature: string, complete: (client: PoolClient) => Promise<boolean>) {
    z.string().regex(/^[0-9a-f]{64}$/).parse(signature);
    return transaction(this.pool, async client => {
      const current = await this.manifest(client, owner, id, token);
      if (current.signature !== signature) throw conflict();
      return complete(client);
    });
  }

  async prepareDraftGroup(owner: string, id: string, channel: "search" | "network", token: string) {
    z.enum(["search", "network"]).parse(channel);
    await transaction(this.pool, async client => {
      const identity = await run(client, owner, id);
      const source = await this.source(client, owner, identity.publication_id, identity.financial_plan_id);
      await this.guard?.(client);
      const current = await run(client, owner, id, true); lease(current, token);
      const rows = (await client.query<Step>("SELECT * FROM campaign_execution_steps WHERE execution_id=$1 ORDER BY ordinal", [id])).rows;
      if (rows.some(item => item.channel === channel && item.kind === "create_draft_group")) return;
      const parent = rows.find(item => item.channel === channel && item.kind === "create_campaign");
      if (current.cancel_requested || !source.connectionValid || source.publication.state !== "prepared" || source.publication.snapshot.version !== 2 ||
          parent?.state !== "verified" || parent.observations_pending || !parent.provider_id) throw conflict();
      await this.draftStopPolicy(client, current, rows, channel);
      const group = draftGroupSchema.parse({ Name: `Группа · sht:${id}:${channel}`, CampaignId: Number(parent.provider_id),
        RegionIds: source.publication.snapshot.geography.regions.map(region => region.id), UnifiedAdGroup: { OfferRetargeting: "NO" } });
      const params = { AdGroups: [group] };
      await client.query("INSERT INTO campaign_execution_steps(id,execution_id,ordinal,channel,kind,marker,params,params_hash) VALUES($1,$2,$3,$4,'create_draft_group',$5,$6,$7)",
        [randomUUID(), id, Math.max(...rows.map(item => item.ordinal)) + 1, channel, group.Name, JSON.stringify(params), digest(params)]);
      await recordEvent(client, owner, source.business_id, `execution:draft-group:${id}:${channel}`, "campaign_draft_group_prepared",
        current.mode === "financial_drafts" ? "Подготовлена пустая группа в немодерированном черновике. Показы не разрешены." :
          "Подготовлена пустая группа в черновике. Остановка кампании не подтверждена; объявления и показы не разрешены.", { executionId: id, channel });
    });
    return this.read(owner, id);
  }

  async prepareDraftContent(owner: string, id: string, channel: "search" | "network", token: string, targeting: unknown) {
    z.enum(["search", "network"]).parse(channel);
    const update = targetingUpdateSchema.parse(targeting);
    await transaction(this.pool, async client => {
      const identity = await run(client, owner, id);
      const source = await this.source(client, owner, identity.publication_id, identity.financial_plan_id);
      await this.guard?.(client);
      const current = await run(client, owner, id, true); lease(current, token);
      const rows = (await client.query<Step>("SELECT * FROM campaign_execution_steps WHERE execution_id=$1 ORDER BY ordinal", [id])).rows;
      const existing = rows.find(item => item.channel === channel && item.kind === "configure_autotargeting");
      if (existing) { if (existing.params_hash !== digest(update) || !rows.some(item => item.channel === channel && item.kind === "create_draft_ad")) throw conflict(); return; }
      const parent = rows.find(item => item.channel === channel && item.kind === "create_campaign");
      const group = rows.find(item => item.channel === channel && item.kind === "create_draft_group");
      if (current.cancel_requested || !source.connectionValid || source.publication.state !== "prepared" || source.publication.snapshot.version !== 2 ||
          parent?.state !== "verified" || parent.observations_pending || !parent.provider_id ||
          group?.state !== "verified" || group.observations_pending || !group.provider_id) throw conflict();
      await this.draftStopPolicy(client, current, rows, channel);
      const request = draftAdSchema.parse(responsiveAdRequest({ groupId: Number(group.provider_id), ...source.publication.snapshot.draft.copy }));
      const steps = [{ kind: "configure_autotargeting", params: update }, { kind: "create_draft_ad", params: request }];
      const ordinal = Math.max(...rows.map(item => item.ordinal)) + 1;
      for (const [offset, item] of steps.entries()) await client.query("INSERT INTO campaign_execution_steps(id,execution_id,ordinal,channel,kind,marker,params,params_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
        [randomUUID(), id, ordinal + offset, channel, item.kind, `sht:${id}:${channel}:${item.kind}`, JSON.stringify(item.params), digest(item.params)]);
      await recordEvent(client, owner, source.business_id, `execution:draft-content:${id}:${channel}`, "campaign_draft_content_prepared",
        "Сохранены настройка аудитории и черновик объявления из утверждённого текста. Модерация и показы не разрешены.", { executionId: id, channel });
    });
    return this.read(owner, id);
  }

  async work(owner: string, id: string, stepId: string, token: string) {
    return transaction(this.pool, async client => {
      const current = await run(client, owner, id, true); lease(current, token);
      const item = await step(client, id, stepId);
      const rows = (await client.query<Step>("SELECT * FROM campaign_execution_steps WHERE execution_id=$1 AND channel=$2", [id, item.channel])).rows;
      const creation = rows.find(value => value.kind === "create_campaign");
      if (!creation?.params || digest(creation.params) !== creation.params_hash) throw conflict();
      const expected = z.object({ Campaigns: z.tuple([campaign]) }).strict().parse(creation.params).Campaigns[0];
      const publication = (await client.query<{ client_id: string }>("SELECT client_id FROM campaign_publications WHERE id=$1 AND owner_id=$2", [current.publication_id, owner])).rows[0];
      if (!publication) throw conflict();
      if (item.kind !== "suspend_campaign" && (!item.params || digest(item.params) !== item.params_hash)) throw conflict();
      const content = item.kind === "configure_autotargeting" || item.kind === "create_draft_ad";
      const groupStep = item.kind === "create_draft_group" ? item : content ? rows.find(value => value.kind === "create_draft_group") : null;
      if (groupStep && (!groupStep.params || digest(groupStep.params) !== groupStep.params_hash)) throw conflict();
      const group = groupStep ? z.object({ AdGroups: z.tuple([draftGroupSchema]) }).strict().parse(groupStep.params).AdGroups[0] : null;
      const targetingStep = content ? rows.find(value => value.kind === "configure_autotargeting") : null;
      if (targetingStep && (!targetingStep.params || digest(targetingStep.params) !== targetingStep.params_hash)) throw conflict();
      const targeting = targetingStep ? targetingUpdateSchema.parse(targetingStep.params) : null;
      const ad = item.kind === "create_draft_ad" ? draftAdSchema.parse(item.params) : null;
      const ownTarget = item.kind === "create_draft_ad" || item.provider_id === null ? null : Number(item.provider_id);
      return { state: item.state, kind: item.kind, mode: current.mode, financialPlanId: current.financial_plan_id, dispatchId: item.dispatch_id,
        targetId: item.kind === "create_campaign" || item.kind === "suspend_campaign" ? ownTarget ?? (creation.provider_id === null ? null : Number(creation.provider_id)) :
          item.kind === "configure_autotargeting" ? ownTarget ?? targeting!.Keywords[0].Id : ownTarget,
        campaignId: creation.provider_id === null ? null : Number(creation.provider_id),
        groupId: groupStep?.provider_id ? Number(groupStep.provider_id) : null, group, targeting, ad,
        adId: item.kind === "create_draft_ad" && item.provider_id !== null ? publicAdId(item.provider_id) : null,
        needsReconciliation: item.observations_pending, expected, clientId: publication.client_id, currency: "RUB" as const, connectionId: current.connection_id, connectionVersion: current.connection_version };
    });
  }

  async claim(owner: string, id: string) {
    return transaction(this.pool, async client => {
      const current = await run(client, owner, id, true);
      if (current.lease_valid || !current.active) throw conflict();
      const token = randomUUID();
      await client.query("UPDATE campaign_executions SET lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1", [current.id, token]);
      return { executionId: current.id, leaseToken: token };
    });
  }

  /** Renewal is not a new claim, and cannot revive cancelled or expired execution. */
  async renew(owner: string, id: string, token: string): Promise<boolean> {
    const identity = [uuid.parse(id), owner, uuid.parse(token)];
    return transaction(this.pool, async client => {
      await client.query("SELECT id FROM campaign_executions WHERE id=$1 AND owner_id=$2 FOR UPDATE", identity.slice(0, 2));
      const result = await client.query(`UPDATE campaign_executions SET lease_until=clock_timestamp()+interval '60 seconds'
        WHERE id=$1 AND owner_id=$2 AND lease_token=$3 AND lease_until>clock_timestamp() AND active AND NOT cancel_requested`, identity);
      return result.rowCount === 1;
    });
  }

  /** Cleanup may release its own expired token, but never a replacement handler's token. */
  async release(owner: string, id: string, token: string): Promise<boolean> {
    const result = await this.pool.query("UPDATE campaign_executions SET lease_token=NULL,lease_until=NULL WHERE id=$1 AND owner_id=$2 AND lease_token=$3",
      [uuid.parse(id), owner, uuid.parse(token)]);
    return result.rowCount === 1;
  }

  async dispatch(owner: string, id: string, stepId: string, token: string) {
    return transaction(this.pool, async client => {
      const identity = await run(client, owner, id);
      const source = await this.source(client, owner, identity.publication_id, identity.financial_plan_id);
      await this.guard?.(client);
      const current = await run(client, owner, id, true); lease(current, token);
      const item = await step(client, id, stepId);
      if (item.state !== "prepared" || !source.connectionValid) throw conflict();
      if (current.mode === "financial_drafts" && item.kind === "suspend_campaign") throw conflict();
      if (item.kind !== "suspend_campaign" && (current.cancel_requested || source.publication.state !== "prepared")) throw conflict();
      const earlier = (await client.query<Step>("SELECT * FROM campaign_execution_steps WHERE execution_id=$1 AND ordinal<$2 ORDER BY ordinal", [id, item.ordinal])).rows;
      const draft = ["create_draft_group", "configure_autotargeting", "create_draft_ad"].includes(item.kind);
      if (draft) {
        const parent = earlier.find(value => value.channel === item.channel && value.kind === "create_campaign");
        if (parent?.state !== "verified" || parent.observations_pending || !item.params || digest(item.params) !== item.params_hash) throw conflict();
        await this.draftStopPolicy(client, current, earlier, item.channel);
        if (item.kind === "create_draft_group") {
          const group = z.object({ AdGroups: z.tuple([draftGroupSchema]) }).strict().parse(item.params).AdGroups[0];
          if (Number(parent.provider_id) !== group.CampaignId) throw conflict();
        } else {
          const group = earlier.find(value => value.channel === item.channel && value.kind === "create_draft_group");
          if (group?.state !== "verified" || group.observations_pending || !group.provider_id || !group.params || digest(group.params) !== group.params_hash) throw conflict();
          if (z.object({ AdGroups: z.tuple([draftGroupSchema]) }).strict().parse(group.params).AdGroups[0].CampaignId !== Number(parent.provider_id)) throw conflict();
          if (item.kind === "configure_autotargeting") targetingUpdateSchema.parse(item.params);
          else {
            const targeting = earlier.find(value => value.channel === item.channel && value.kind === "configure_autotargeting");
            if (targeting?.state !== "verified" || targeting.observations_pending || !targeting.params || digest(targeting.params) !== targeting.params_hash ||
                Number(targeting.provider_id) !== targetingUpdateSchema.parse(targeting.params).Keywords[0].Id ||
                draftAdSchema.parse(item.params).Ads[0].AdGroupId !== Number(group.provider_id)) throw conflict();
          }
        }
      } else if (earlier.some(value => value.state !== "verified" || value.observations_pending)) throw conflict();
      let params = item.params;
      if (item.kind === "suspend_campaign") {
        const parent = earlier.find(value => value.channel === item.channel && value.kind === "create_campaign");
        if (!parent?.provider_id) throw conflict();
        params = { SelectionCriteria: { Ids: [Number(parent.provider_id)] } };
      }
      if (!params) throw conflict();
      const dispatchId = randomUUID();
      await client.query("UPDATE campaign_execution_steps SET state='dispatch_possible',dispatch_id=$2,dispatched_at=clock_timestamp(),params=$3,params_hash=$4 WHERE id=$1", [item.id, dispatchId, JSON.stringify(params), digest(params)]);
      await recordEvent(client, owner, source.business_id, `execution:dispatch:${dispatchId}`, "campaign_execution_dispatch_possible",
        "Запрос создания, настройки или остановки рекламы может быть отправлен. При обрыве связи сначала проверим результат в Директе.", { executionId: id, stepId: item.id });
      const service = item.kind === "create_draft_group" ? "adgroups" as const : item.kind === "configure_autotargeting" ? "keywords" as const : item.kind === "create_draft_ad" ? "ads" as const : "campaigns" as const;
      const method = item.kind === "suspend_campaign" ? "suspend" as const : item.kind === "configure_autotargeting" ? "update" as const : "add" as const;
      await this.guard?.(client);
      return { dispatchId, service, method, params, expectedCount: 1 };
    });
  }

  async observe(owner: string, id: string, stepId: string, dispatchId: string, input: unknown) {
    const result = observationSchema.parse(input);
    return transaction(this.pool, async client => {
      await run(client, owner, id, true);
      const item = await step(client, id, stepId);
      if (item.dispatch_id !== uuid.parse(dispatchId) || (result.status === "applied" && typeof result.id === "string" && item.kind !== "create_draft_ad")) throw conflict();
      // A late response is a fact about the original dispatch, not permission to advance.
      const inserted = await client.query("INSERT INTO campaign_execution_observations(id,step_id,dispatch_id,result,result_hash) VALUES($1,$2,$3,$4,$5) ON CONFLICT(dispatch_id,result_hash) DO NOTHING", [randomUUID(), item.id, dispatchId, JSON.stringify(result), digest(result)]);
      if (inserted.rowCount) await client.query("UPDATE campaign_execution_steps SET observations_pending=true WHERE id=$1", [item.id]);
    });
  }

  async settle(owner: string, id: string, stepId: string, token: string) {
    await transaction(this.pool, async client => {
      const current = await run(client, owner, id, true); lease(current, token);
      const item = await step(client, id, stepId);
      if (!item.dispatch_id) throw conflict();
      const observed = (await client.query<{ result: Observation }>("SELECT result FROM campaign_execution_observations WHERE step_id=$1", [item.id])).rows.map(row => observationSchema.parse(row.result));
      const ids = new Set(observed.flatMap(value => value.status === "applied" ? [String(value.id)] : []));
      const rejected = observed.some(value => value.status === "rejected");
      const expected = item.kind === "suspend_campaign" ? Number((item.params?.SelectionCriteria as { Ids: number[] })?.Ids[0]) : item.kind === "configure_autotargeting" ? targetingUpdateSchema.parse(item.params).Keywords[0].Id : item.provider_id;
      const contradictory = ids.size > 1 || (rejected && (ids.size > 0 || item.state === "verified")) || (expected !== null && [...ids].some(value => value !== String(expected)));
      const state = contradictory ? "unknown" : item.state === "verified" ? "verified" : ids.size === 1 ? "applied" : rejected ? "rejected" : "unknown";
      const resultId = contradictory ? item.provider_id : state === "applied" ? [...ids][0]! : item.provider_id;
      await client.query("UPDATE campaign_execution_steps SET state=$2,provider_id=$3,observations_pending=false WHERE id=$1", [item.id, state, resultId]);
      if (state !== item.state || String(resultId) !== String(item.provider_id)) {
        const business = (await client.query<{ business_id: string }>("SELECT business_id FROM campaign_publications WHERE id=$1", [current.publication_id])).rows[0]!;
        const reason = state === "unknown" ? "Результат запроса в Директ пока неясен. Повторное создание запрещено; нужна сверка." : state === "rejected" ? "Директ отклонил создание или остановку объекта. Запрос автоматически не повторяется." : "Ответ Директа сохранён. Итоговые свойства объекта ещё нужно подтвердить чтением.";
        await recordEvent(client, owner, business.business_id, `execution:result:${item.id}:${digest({ state, observed })}`, "campaign_execution_result", reason, { executionId: id, stepId: item.id, state });
      }
    });
    return this.read(owner, id);
  }

  async verify(owner: string, id: string, stepId: string, token: string, evidence: unknown) {
    const proof = z.union([
      z.object({ id: providerId, matchesRequest: z.literal(true), state: z.literal("OFF"), status: z.literal("DRAFT") }).strict(),
      z.object({ id: providerId, matchesRequest: z.literal(true), state: z.enum(["OFF", "ON", "SUSPENDED", "ENDED", "ARCHIVED"]) }).strict(),
      z.object({ id: providerId, matchesRequest: z.literal(true), status: z.literal("DRAFT"), campaignId: providerId }).strict(),
      z.object({ id: adIdSchema, matchesRequest: z.literal(true), status: z.literal("DRAFT"), campaignId: providerId, groupId: providerId }).strict(),
      z.object({ id: providerId, matchesRequest: z.literal(true), kind: z.literal("autotargeting"), campaignId: providerId, groupId: providerId }).strict(),
    ]).parse(evidence);
    await transaction(this.pool, async client => {
      const current = await run(client, owner, id, true); lease(current, token);
      const item = await step(client, id, stepId);
      if (current.mode === "technical" && item.kind === "create_campaign" && "status" in proof) throw conflict();
      if (current.mode === "financial_drafts" && item.kind === "create_campaign" &&
          (!("state" in proof) || proof.state !== "OFF" || !("status" in proof) || proof.status !== "DRAFT")) throw conflict();
      if (!["dispatch_possible", "applied", "unknown", "verified"].includes(item.state) || (item.provider_id && item.provider_id !== String(proof.id))) throw conflict();
      const results = (await client.query<{ result: Observation }>("SELECT result FROM campaign_execution_observations WHERE step_id=$1", [item.id])).rows.map(row => observationSchema.parse(row.result));
      if (results.some(value => value.status === "rejected" || (value.status === "applied" && String(value.id) !== String(proof.id)))) throw conflict();
      if (item.kind === "create_draft_group") {
        const group = z.object({ AdGroups: z.tuple([draftGroupSchema]) }).strict().parse(item.params).AdGroups[0];
        if (!("status" in proof) || !("campaignId" in proof) || "groupId" in proof || proof.campaignId !== group.CampaignId) throw conflict();
      } else if (item.kind === "configure_autotargeting" || item.kind === "create_draft_ad") {
        const parents = (await client.query<Step>("SELECT * FROM campaign_execution_steps WHERE execution_id=$1 AND channel=$2", [id, item.channel])).rows;
        const group = parents.find(value => value.kind === "create_draft_group"), parent = parents.find(value => value.kind === "create_campaign");
        if (!("groupId" in proof) || !group?.provider_id || !parent?.provider_id || proof.groupId !== Number(group.provider_id) || proof.campaignId !== Number(parent.provider_id)) throw conflict();
        if (item.kind === "configure_autotargeting") {
          if (!("kind" in proof) || proof.id !== targetingUpdateSchema.parse(item.params).Keywords[0].Id) throw conflict();
        } else if (!("status" in proof) || draftAdSchema.parse(item.params).Ads[0].AdGroupId !== proof.groupId) throw conflict();
      } else {
        if (!("state" in proof)) throw conflict();
        if (item.kind === "suspend_campaign" && (proof.state !== "SUSPENDED" || Number((item.params?.SelectionCriteria as { Ids: number[] })?.Ids[0]) !== proof.id)) throw conflict();
      }
      await client.query("UPDATE campaign_execution_steps SET state='verified',provider_id=$2,observations_pending=false,verification=$3 WHERE id=$1", [item.id, proof.id, JSON.stringify(proof)]);
      const business = (await client.query<{ business_id: string }>("SELECT business_id FROM campaign_publications WHERE id=$1", [current.publication_id])).rows[0]!;
      const reason = item.kind === "create_draft_ad" ? "Черновик объявления с утверждённым текстом подтверждён в Директе. На модерацию не отправлялся." :
        item.kind === "configure_autotargeting" ? "Настройки автоматического подбора аудитории подтверждены. Копия условия не создавалась." :
        item.kind === "create_draft_group" ? "Номер и настройки пустой группы подтверждены. Объявления и показы не запущены." :
        item.kind === "suspend_campaign" ? "Получено подтверждение: показы кампании остановлены." :
        current.mode === "financial_drafts" ? "Кампания подтверждена как немодерированный черновик без показов." : "Номер созданной кампании подтверждён. Остановку показов ещё нужно проверить отдельно.";
      await recordEvent(client, owner, business.business_id, `execution:verified:${item.id}`, "campaign_execution_verified", reason, { executionId: id, stepId: item.id, providerId: proof.id });
    });
    return this.read(owner, id);
  }

  async cancel(owner: string, id: string) {
    await transaction(this.pool, async client => {
      const current = await run(client, owner, id, true);
      await client.query("UPDATE campaign_executions SET cancel_requested=true WHERE id=$1", [current.id]);
      await client.query("UPDATE campaign_execution_steps SET state='cancelled' WHERE execution_id=$1 AND state='prepared' AND kind IN ('create_campaign','create_draft_group','configure_autotargeting','create_draft_ad')", [id]);
      await client.query("UPDATE campaign_execution_steps s SET state='cancelled' WHERE s.execution_id=$1 AND s.state='prepared' AND s.kind='suspend_campaign' AND EXISTS(SELECT 1 FROM campaign_execution_steps p WHERE p.execution_id=s.execution_id AND p.channel=s.channel AND p.kind='create_campaign' AND p.state IN ('cancelled','rejected'))", [id]);
      await client.query("UPDATE campaign_executions SET active=false WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM campaign_execution_steps WHERE execution_id=$1 AND state NOT IN ('cancelled','rejected'))", [id]);
      const business = (await client.query<{ business_id: string }>("SELECT business_id FROM campaign_publications WHERE id=$1", [current.publication_id])).rows[0]!;
      await recordEvent(client, owner, business.business_id, `execution:cancel:${id}`, "campaign_execution_cancel_requested", "Запрошена отмена подготовки. Уже отправленные запросы нужно сверить с Директом; деньги не освобождаются автоматически.", { executionId: id });
    });
    return this.read(owner, id);
  }
}
