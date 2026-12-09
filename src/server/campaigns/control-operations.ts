import { readVerifiedDirectTerms } from "./control-financial-admission";
import { todayInTimeZone } from "./budget-plan";
import { draftAdSchema, type DraftAd } from "../integrations/direct-ad-inventory";
import type { AdId } from "../integrations/direct-identifiers";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import { financialControlSource } from "./financial-plans";
import { executionCampaignSchema, type ExecutionCampaign } from "./execution-store";
import { periodControlRequest, type DirectPeriodControl, type PeriodControlPlan, type PeriodControlOutcome, type PeriodControlPermit } from "../integrations/direct-period-control";

const number = z.number().int().positive().safe();
const commandSchema = z.object({ operationId: z.uuid(), executionId: z.uuid(), campaignId: number,
  kind: z.enum(["moderate", "launch", "increase", "restore", "stop"]), targetSpendLimitMicros: number.optional(), optimizationDecisionId: z.uuid().optional(), restoreOf: z.uuid().optional(), launchAfter: z.uuid().optional(),
  explanation: z.string().trim().min(1).max(2000) }).strict();
type Command = z.infer<typeof commandSchema>;
type State = "prepared" | "dispatch_possible" | "unknown" | "pending" | "verified" | "rejected" | "cancelled" | "stale";
type Row = { id: string; owner_id: string; business_id: string; plan_id: string; publication_id: string; financial_plan_id: string;
  execution_id: string; campaign_id: string; operation_id: string; kind: Command["kind"]; restore_of: string | null; launch_after: string | null; followup_operation_id: string;
  source_hash: string; connection_id: string; connection_version: string; client_id: string; request_hash: string;
  specification: PeriodControlPlan; explanation: string; state: State; dispatch_id: string | null; dispatch_until: Date | null;
  optimization_decision_id: string | null; transmitted_at: Date | null; admission: unknown; created_at: Date; updated_at: Date;
  blocked_reason: "awaiting_financial_admission" | "source_changed" | "provider_unavailable" | "expired" | "period_not_started" | null };

const admissionSchema = z.object({ version: z.literal(1), policyId: z.string().min(1).max(200),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/), requestHash: z.string().regex(/^[a-f0-9]{64}$/),
  planId: z.uuid(), clientId: z.string().regex(/^[1-9]\d{0,15}$/), limitKopecks: z.string().regex(/^[1-9]\d*$/),
  totalLiabilityKopecks: z.string().regex(/^[1-9]\d*$/), checkedAt: z.iso.datetime(), expiresAt: z.iso.datetime() }).strict();
export type VerifiedControlAdmission = z.infer<typeof admissionSchema>;
export type ControlFinancialGate = (client: PoolClient, operation: Readonly<Row>,
  source: Awaited<ReturnType<typeof financialControlSource>>) => Promise<VerifiedControlAdmission>;
export type ControlSource = { connectionId: string; connectionVersion: string; clientId: string; currency: string };
type Context = { source: Awaited<ReturnType<typeof financialControlSource>> | null; businessId: string; planId: string; hash: string; expected: ExecutionCampaign;
  financialPlanId: string; publicationId: string; account: ControlSource; ad: { id: AdId; request: DraftAd } };

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const conflict = () => new DomainError("Кампания, подключение или бюджет изменились. Старое действие не отправлено.", 409);
async function lockOwner(client: PoolClient, owner: string) {
  if (!(await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [owner])).rowCount) throw new DomainError("Владелец не найден.", 404);
}
const view = (row: Row) => ({ id: row.id, businessId: row.business_id, campaignId: row.campaign_id,
  kind: row.kind, state: row.state, explanation: row.explanation, restoreOf: row.restore_of,
  message: row.blocked_reason === "awaiting_financial_admission" ? "Условия оплаты ещё проверяются. Показы не запущены."
    : row.blocked_reason === "source_changed" ? "Доступ или настройки изменились. Нужна новая подготовка."
      : row.blocked_reason === "provider_unavailable" ? "Не удалось получить сведения Яндекса. Повторим чтение позже."
        : row.blocked_reason === "expired" ? "Проверка изменения устарела. Нужна новая подготовка."
          : row.blocked_reason === "period_not_started" ? "Объявления одобрены. Реклама начнётся в согласованную дату." : null,
  createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
  canCancel: row.state === "prepared", canRestore: row.state === "verified" && ["increase", "restore", "stop"].includes(row.kind) });

/** Durable commands and receipts. No provider calls outside the supplied adapter;
 * a verified financial gate remains mandatory before any outgoing paid action. */
export class CampaignControlOperations {
  constructor(private readonly pool: Pool, private readonly gate?: ControlFinancialGate,
    private readonly automaticGuard?: (db: PoolClient, owner: string, id: string, phase: "dispatch" | "transmit") => Promise<void>) {}

  private async context(client: PoolClient, owner: string, executionId: string, campaignId: number, exclude?: string, stopping = false): Promise<Context> {
    const execution = (await client.query<{ financial_plan_id: string; publication_id: string; connection_id: string; connection_version: string }>(
      "SELECT financial_plan_id,publication_id,connection_id,connection_version FROM campaign_executions WHERE id=$1 AND owner_id=$2 AND mode='financial_drafts' AND ($3::boolean OR NOT cancel_requested) FOR SHARE",
      [executionId, owner, stopping])).rows[0];
    if (!execution) throw new DomainError("Собственная подготовленная кампания не найдена.", 404);
    const complete = (await client.query<{ total: string; channels: string; valid: boolean }>(`SELECT count(*)::text total,count(DISTINCT channel)::text channels,
      bool_and(state=\'verified\' AND NOT observations_pending AND provider_id IS NOT NULL AND kind IN (\'create_campaign\',\'create_draft_group\',\'configure_autotargeting\',\'create_draft_ad\')) valid
      FROM campaign_execution_steps WHERE execution_id=$1`, [executionId])).rows[0]!;
    if (!complete.valid || Number(complete.channels) < 1 || Number(complete.total) !== Number(complete.channels) * 4) throw conflict();
    const identity = (await client.query<{ business_id: string; plan_id: string; client_id: string }>(
      "SELECT business_id,plan_id,client_id FROM campaign_financial_plans WHERE id=$1 AND owner_id=$2 FOR SHARE", [execution.financial_plan_id, owner])).rows[0];
    if (!identity) throw conflict();
    if (!stopping && (await client.query(`SELECT h.id FROM campaign_safety_stops h JOIN jobs j ON j.owner_id=h.owner_id AND j.dedupe_key='campaign-safety-stop:'||h.id::text
      WHERE h.owner_id=$1 AND h.execution_id=$2 AND h.campaign_id=$3 AND j.state<>'succeeded' LIMIT 1`, [owner, executionId, campaignId])).rowCount) {
      throw new DomainError("Сначала завершите защитную проверку кампании. Новые расходы пока запрещены.", 409);
    }
    const safety = (await client.query<{ permit_id: string }>(`SELECT c.permit_id FROM campaign_safety_confirmations c JOIN campaign_safety_stops h ON h.id=c.stop_id
      WHERE h.owner_id=$1 AND h.execution_id=$2 AND h.campaign_id=$3 ORDER BY c.created_at DESC,c.permit_id DESC LIMIT 1`, [owner, executionId, campaignId])).rows[0];
    const source = stopping ? null : await financialControlSource(client, owner, execution.financial_plan_id);
    if (source && (source.current.connectionId !== execution.connection_id || source.current.connectionVersion !== execution.connection_version)) throw conflict();
    const connection = (await client.query<{ publication_version: string; client_id: string; currency: string }>(
      "SELECT publication_version,client_id,currency FROM direct_connections WHERE id=$1 AND owner_id=$2 AND client_id=$3 AND status='connected' AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp()) FOR SHARE", [execution.connection_id, owner, identity.client_id])).rows[0];
    if (!connection || connection.currency !== "RUB") throw conflict();
    const account = { connectionId: execution.connection_id, connectionVersion: connection.publication_version, clientId: connection.client_id, currency: connection.currency };
    const steps = (await client.query<{ params: { Campaigns: unknown[] }; params_hash: string; id: string; channel: string }>(
      "SELECT id,params,params_hash,channel FROM campaign_execution_steps WHERE execution_id=$1 AND kind='create_campaign' AND provider_id=$2 AND state='verified' AND NOT observations_pending FOR SHARE", [executionId, campaignId])).rows;
    if (steps.length !== 1 || steps[0]!.params.Campaigns.length !== 1) throw conflict();
    const ads = (await client.query<{ id: string; provider_id: string; params_hash: string; params: unknown }>("SELECT id,provider_id::text,params_hash,params FROM campaign_execution_steps WHERE execution_id=$1 AND channel=$2 AND kind=\'create_draft_ad\' AND state=\'verified\' AND NOT observations_pending FOR SHARE", [executionId, steps[0]!.channel])).rows;
    if (ads.length !== 1 || !ads[0]!.provider_id) throw conflict();
    const adNumber = BigInt(ads[0]!.provider_id);
    const ad = { id: adNumber <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(adNumber) : ads[0]!.provider_id, request: draftAdSchema.parse(ads[0]!.params) };
    const previous = (await client.query<Row>("SELECT * FROM campaign_control_operations WHERE owner_id=$1 AND execution_id=$2 AND campaign_id=$3 AND state='verified' AND ($4::uuid IS NULL OR id<>$4) ORDER BY created_at DESC,id DESC LIMIT 1 FOR SHARE",
      [owner, executionId, campaignId, exclude ?? null])).rows[0];
    const expected = executionCampaignSchema.parse(previous?.specification.after ?? steps[0]!.params.Campaigns[0]);
    return { source, businessId: identity.business_id, planId: identity.plan_id, expected, ad, financialPlanId: execution.financial_plan_id, publicationId: execution.publication_id,
      account,
      hash: hash({ sourceHash: source ? source.current.sourceHash : hash({ purpose: "owned_stop:v1", owner, ...identity, account }), executionId, campaignId,
        campaignStep: steps[0]!.id, paramsHash: steps[0]!.params_hash, adId: ads[0]!.provider_id, adHash: ads[0]!.params_hash, latest: previous?.request_hash ?? null, ...(safety ? { safety: safety.permit_id } : {}) }) };
  }

  private async row(client: PoolClient, owner: string, id: string): Promise<Row> {
    const row = (await client.query<Row>("SELECT * FROM campaign_control_operations WHERE id=$1 AND owner_id=$2 FOR UPDATE", [z.uuid().parse(id), owner])).rows[0];
    if (!row) throw new DomainError("Изменение кампании не найдено.", 404);
    return row;
  }

  /** Server-side inspection of the exact owned target; grants no dispatch or spending permission. */
  async inspectWithin(client: PoolClient, owner: string, value: unknown) {
    const input = z.object({ executionId: z.uuid(), campaignId: z.number().int().positive().safe() }).strict().parse(value);
    await lockOwner(client, owner);
    const current = await this.context(client, owner, input.executionId, input.campaignId);
    if (!current.source) throw conflict();
    return { ...current, source: current.source };
  }

  async targets(owner: string, businessId: string) {
    z.uuid().parse(businessId);
    const terms = readVerifiedDirectTerms();
    const rows = (await this.pool.query<{ execution_id: string; campaign_id: string; plan_id: string; channel: "search" | "network"; starts_on: string; ends_on: string; time_zone: string; client_id: string; waiting: boolean; launched: boolean; latest_control_at: Date | null }>(`SELECT e.id execution_id,s.provider_id::text campaign_id,p.id plan_id,s.channel,to_char(p.starts_on,\'YYYY-MM-DD\') starts_on,to_char(p.ends_on,\'YYYY-MM-DD\') ends_on,s.params#>>'{Campaigns,0,TimeZone}' time_zone,f.client_id,
      EXISTS(SELECT 1 FROM campaign_control_operations c WHERE c.execution_id=e.id AND c.campaign_id=s.provider_id AND c.state IN (\'prepared\',\'dispatch_possible\',\'unknown\',\'pending\')) waiting,
      COALESCE((SELECT c.kind=\'launch\' FROM campaign_control_operations c WHERE c.execution_id=e.id AND c.campaign_id=s.provider_id AND c.kind IN (\'launch\',\'stop\') AND c.state=\'verified\' ORDER BY c.updated_at DESC,c.id DESC LIMIT 1),false) launched,
      (SELECT c.updated_at FROM campaign_control_operations c WHERE c.execution_id=e.id AND c.campaign_id=s.provider_id AND c.kind IN ('launch','stop') AND c.state='verified' ORDER BY c.updated_at DESC,c.id DESC LIMIT 1) latest_control_at
      FROM campaign_executions e JOIN campaign_financial_plans f ON f.id=e.financial_plan_id JOIN budget_plans p ON p.id=f.plan_id
      JOIN campaign_execution_steps s ON s.execution_id=e.id AND s.kind=\'create_campaign\' AND s.state=\'verified\'
      WHERE e.owner_id=$1 AND f.business_id=$2 AND e.mode=\'financial_drafts\' AND NOT e.cancel_requested AND f.cancelled_at IS NULL
      AND EXISTS(SELECT 1 FROM campaign_execution_steps a WHERE a.execution_id=e.id AND a.channel=s.channel AND a.kind=\'create_draft_ad\' AND a.state=\'verified\')
      AND NOT EXISTS(SELECT 1 FROM campaign_execution_steps a WHERE a.execution_id=e.id AND (a.state<>\'verified\' OR a.observations_pending))
      ORDER BY p.starts_on DESC,e.created_at DESC,s.ordinal LIMIT 50`, [owner, businessId])).rows;
    const safety = (await this.pool.query<{ execution_id: string; campaign_id: string; checking: boolean; confirmed_at: Date | null }>(`SELECT h.execution_id,h.campaign_id::text,
      bool_or(j.state<>'succeeded') checking,max(c.created_at) confirmed_at FROM campaign_safety_stops h
      JOIN jobs j ON j.owner_id=h.owner_id AND j.dedupe_key='campaign-safety-stop:'||h.id::text
      LEFT JOIN campaign_safety_confirmations c ON c.stop_id=h.id WHERE h.owner_id=$1 AND h.business_id=$2
      GROUP BY h.execution_id,h.campaign_id`, [owner, businessId])).rows;
    const safetyByCampaign = new Map(safety.map(s => [s.execution_id + ":" + s.campaign_id, s]));
    return rows.map(row => {
      const stop = safetyByCampaign.get(row.execution_id + ":" + row.campaign_id);
      const waiting = row.waiting || !!stop?.checking;
      const launched = row.launched && (!stop?.confirmed_at || !!row.latest_control_at && row.latest_control_at > stop.confirmed_at);
      const today = todayInTimeZone(row.time_zone);
      return ({ businessId, executionId: row.execution_id, campaignId: Number(row.campaign_id), planId: row.plan_id,
      channel: row.channel, startsOn: row.starts_on, endsOn: row.ends_on, waiting, launchConfirmed: launched,
      canRequestStop: launched && !waiting,
      canRequestLaunch: process.env.AD_SPENDING_ENABLED === "true" && !waiting && !launched && today <= row.ends_on
        && !!terms?.accounts.some(term => term.clientId === row.client_id && term.verifiedOn <= today && term.validThrough >= row.ends_on) });
    });
  }

  async history(owner: string, businessId: string) {
    z.uuid().parse(businessId);
    const rows = await this.pool.query<Row>("SELECT * FROM campaign_control_operations WHERE owner_id=$1 AND business_id=$2 ORDER BY created_at DESC,id DESC LIMIT 100", [owner, businessId]);
    return rows.rows.map(view);
  }

  async restore(owner: string, id: string, operationId: string, adapterFor: (source: ControlSource) => Promise<DirectPeriodControl>) {
    const previous = await transaction(this.pool, async client => {
      await lockOwner(client, owner); const row = await this.row(client, owner, id);
      if (row.state !== "verified" || !["increase", "restore", "stop"].includes(row.kind)) throw conflict();
      return row;
    });
    return this.prepare(owner, { operationId, executionId: previous.execution_id, campaignId: Number(previous.campaign_id),
      kind: previous.kind === "stop" ? "launch" : "restore", restoreOf: id,
      explanation: previous.kind === "stop" ? "Владелец запросил возврат рекламы в работу. Период и общий бюджет сохраняются." : "Владелец вернул прежний предел расходов. Новая проверка учитывает оставшийся общий бюджет." }, adapterFor);
  }

  async followUpId(owner: string, id: string): Promise<string | null> {
    z.uuid().parse(id);
    return (await this.pool.query<{ id: string }>("SELECT id FROM campaign_control_operations WHERE owner_id=$1 AND launch_after=$2", [owner, id])).rows[0]?.id ?? null;
  }

  async followUp(owner: string, id: string, adapterFor: (source: ControlSource) => Promise<DirectPeriodControl>) {
    const parent = await transaction(this.pool, async client => {
      await lockOwner(client, owner); const row = await this.row(client, owner, id);
      if (row.kind !== "moderate" || row.state !== "verified") throw conflict();
      return row;
    });
    return this.prepare(owner, { operationId: parent.followup_operation_id, executionId: parent.execution_id,
      campaignId: Number(parent.campaign_id), kind: "launch", launchAfter: parent.id,
      explanation: "Объявление одобрено Яндексом. Проверяем запуск в пределах согласованного периода и бюджета." }, adapterFor);
  }

  async read(owner: string, id: string) {
    return transaction(this.pool, async client => { await lockOwner(client, owner); return view(await this.row(client, owner, id)); });
  }

  async prepare(owner: string, value: unknown, adapterFor: (source: ControlSource) => Promise<DirectPeriodControl>) {
    const command = commandSchema.parse(value);
    if ((command.kind === "restore" && !command.restoreOf) || (command.restoreOf && !["restore", "launch"].includes(command.kind)) || (command.restoreOf && command.targetSpendLimitMicros !== undefined)) {
      throw new DomainError("Для возврата нужно своё прежнее изменение; сумму нельзя задавать отдельно.", 409);
    }
    const begin = await transaction(this.pool, async client => {
      await lockOwner(client, owner);
      const previous = (await client.query<Row>("SELECT * FROM campaign_control_operations WHERE owner_id=$1 AND operation_id=$2", [owner, command.operationId])).rows[0];
      if (previous) { this.sameCommand(previous, command); return { previous }; }
      const current = await this.context(client, owner, command.executionId, command.campaignId, undefined, command.kind === "stop");
      if (command.launchAfter) {
        const parent = await this.row(client, owner, command.launchAfter);
        if (command.kind !== "launch" || parent.kind !== "moderate" || parent.state !== "verified"
          || parent.execution_id !== command.executionId || parent.campaign_id !== String(command.campaignId)) throw conflict();
      }
      if (command.optimizationDecisionId) {
        const decision = (await client.query<{ kind: string; proposed_net_limit_micros: string | null; explanation: string }>(
          "SELECT kind,proposed_net_limit_micros,explanation FROM optimization_decisions WHERE id=$1 AND owner_id=$2 AND execution_id=$3 AND campaign_id=$4 AND plan_id=$5 AND state='pending' AND command_operation_id=$6",
          [command.optimizationDecisionId, owner, command.executionId, command.campaignId, current.planId, command.operationId])).rows[0];
        if (!decision || !["increase", "pause_budget", "pause_trial", "pause_inefficient"].includes(decision.kind)
          || command.kind !== (decision.kind === "increase" ? "increase" : "stop")
          || command.explanation !== decision.explanation || command.restoreOf || command.launchAfter
          || (decision.kind === "increase" ? String(command.targetSpendLimitMicros) !== decision.proposed_net_limit_micros : command.targetSpendLimitMicros !== undefined)) throw conflict();
      }
      let target = command.targetSpendLimitMicros;
      if (command.restoreOf) {
        const parent = await this.row(client, owner, command.restoreOf);
        if (parent.state !== "verified" || parent.execution_id !== command.executionId || parent.campaign_id !== String(command.campaignId)
          || (command.kind === "launch" ? parent.kind !== "stop" : !["increase", "restore"].includes(parent.kind))) throw conflict();
        const values = [parent.specification.before.UnifiedCampaign.BiddingStrategy.Search, parent.specification.before.UnifiedCampaign.BiddingStrategy.Network];
        const active = values.find(item => item.BiddingStrategyType === "WB_MAXIMUM_CLICKS");
        if (!active || active.BiddingStrategyType !== "WB_MAXIMUM_CLICKS") throw conflict();
        target = command.kind === "launch" ? undefined : active.WbMaximumClicks.CustomPeriodBudget.SpendLimit;
      }
      return { current, target };
    });
    if (begin.previous) return view(begin.previous);
    const prepared = await (await adapterFor(begin.current.account)).prepare({ operationId: command.operationId,
      campaignId: command.campaignId, kind: command.kind, expected: begin.current.expected, ad: begin.current.ad,
      ...(begin.target === undefined ? {} : { targetSpendLimitMicros: begin.target }) });
    return transaction(this.pool, async client => {
      await lockOwner(client, owner);
      const previous = (await client.query<Row>("SELECT * FROM campaign_control_operations WHERE owner_id=$1 AND operation_id=$2", [owner, command.operationId])).rows[0];
      if (previous) { this.sameCommand(previous, command); return view(previous); }
      const current = await this.context(client, owner, command.executionId, command.campaignId, undefined, command.kind === "stop");
      if (current.hash !== begin.current.hash || (!isDeepStrictEqual(prepared.before, current.expected) || !isDeepStrictEqual(prepared.ad, current.ad))) throw conflict();
      const row = (await client.query<Row>(`INSERT INTO campaign_control_operations
        (id,owner_id,business_id,plan_id,publication_id,financial_plan_id,execution_id,campaign_id,operation_id,kind,restore_of,launch_after,source_hash,connection_id,connection_version,client_id,request_hash,specification,explanation,optimization_decision_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
        [randomUUID(), owner, current.businessId, current.planId, current.publicationId,
          current.financialPlanId, command.executionId, command.campaignId, command.operationId, command.kind, command.restoreOf ?? null, command.launchAfter ?? null,
          current.hash, current.account.connectionId, current.account.connectionVersion, current.account.clientId,
          prepared.requestHash, JSON.stringify(prepared), command.explanation, command.optimizationDecisionId ?? null])).rows[0]!;
      await recordEvent(client, owner, row.business_id, `campaign-control:prepared:${row.id}`, "campaign_control_prepared",
        "Изменение кампании подготовлено. Перед отправкой проверим текущие настройки и общий предел расходов.", { controlId: row.id, kind: row.kind, campaignId: row.campaign_id });
      return view(row);
    });
  }

  private sameCommand(row: Row, command: Command): void {
    if (row.execution_id !== command.executionId || row.campaign_id !== String(command.campaignId) || row.kind !== command.kind
      || (row.optimization_decision_id ?? null) !== (command.optimizationDecisionId ?? null)
      || row.restore_of !== (command.restoreOf ?? null) || row.launch_after !== (command.launchAfter ?? null) || row.explanation !== command.explanation) throw conflict();
    if (command.kind !== "launch" && command.kind !== "moderate" && command.kind !== "stop" && command.kind !== "restore") {
      const values = [row.specification.after.UnifiedCampaign.BiddingStrategy.Search, row.specification.after.UnifiedCampaign.BiddingStrategy.Network];
      const active = values.find(item => item.BiddingStrategyType === "WB_MAXIMUM_CLICKS");
      if (!active || active.BiddingStrategyType !== "WB_MAXIMUM_CLICKS" || active.WbMaximumClicks.CustomPeriodBudget.SpendLimit !== command.targetSpendLimitMicros) throw conflict();
    } else if (command.targetSpendLimitMicros !== undefined) throw conflict();
  }

  async work(owner: string, id: string) {
    return transaction(this.pool, async client => {
      await lockOwner(client, owner); const row = await this.row(client, owner, id);
      const current = await this.context(client, owner, row.execution_id, Number(row.campaign_id), row.id, row.kind === "stop");
      if (current.hash !== row.source_hash) throw conflict();
      return { record: row, source: current.account };
    });
  }

  private async guardAutomatic(db: PoolClient, owner: string, row: Row, phase: "dispatch" | "transmit") {
    if (!row.optimization_decision_id) return;
    if (!this.automaticGuard) throw new DomainError("Автоматическое решение требует повторной проверки своих данных.", 409);
    await this.automaticGuard(db, owner, row.id, phase);
  }

  async expireUnsent(owner: string, id: string) {
    return transaction(this.pool, async client => {
      await lockOwner(client, owner); const row = await this.row(client, owner, id);
      const now = (await client.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
      if (row.transmitted_at || ["verified", "rejected", "cancelled", "stale"].includes(row.state)) return false;
      const expired = row.state === "prepared" ? Date.parse(row.specification.expiresAt) <= now.getTime() : !!row.dispatch_until && row.dispatch_until <= now;
      if (!expired) return false;
      await client.query("UPDATE campaign_control_operations SET state='cancelled',blocked_reason='expired',updated_at=clock_timestamp() WHERE id=$1", [id]);
      await recordEvent(client, owner, row.business_id, `campaign-control:expired:${id}`, "campaign_control_cancelled",
        "Изменение не отправлено: срок проверки истёк. Запрос отменён без обращения к площадке.", { controlId: id, campaignId: row.campaign_id });
      return true;
    });
  }

  async dispatch(owner: string, id: string, request: Parameters<PeriodControlPermit>[0]) {
    return transaction(this.pool, async client => {
      await lockOwner(client, owner); const row = await this.row(client, owner, id);
      if (row.state !== "prepared" || row.operation_id !== request.operationId || row.request_hash !== request.requestHash
        || row.campaign_id !== String(request.campaignId)
        || !isDeepStrictEqual(periodControlRequest(row.specification), { service: request.service, method: request.method, params: request.params })) throw conflict();
      const current = await this.context(client, owner, row.execution_id, Number(row.campaign_id), row.id, row.kind === "stop");
      if (current.hash !== row.source_hash) throw conflict();
      await this.guardAutomatic(client, owner, row, "dispatch");
      let proof: unknown, expires: number;
      if (row.kind === "stop") {
        if (request.service !== "campaigns" || request.method !== "suspend") throw conflict();
        const clock = (await client.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
        expires = clock.getTime() + 20000;
        proof = { version: 1, kind: "owned_stop", sourceHash: row.source_hash, requestHash: row.request_hash,
          checkedAt: clock.toISOString(), expiresAt: new Date(expires).toISOString() };
      } else {
        if (!current.source || process.env.AD_SPENDING_ENABLED !== "true" || !this.gate) throw new DomainError("Финансовые условия запуска или изменения бюджета ещё не подтверждены.", 409);
        const money = admissionSchema.parse(await this.gate(client, structuredClone(row), current.source));
        const clock = (await client.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
        if (money.requestHash !== row.request_hash || money.sourceHash !== row.source_hash || money.planId !== row.plan_id
          || money.clientId !== row.client_id || money.limitKopecks !== current.source.current.limitKopecks
          || BigInt(money.totalLiabilityKopecks) > BigInt(money.limitKopecks)
          || Date.parse(money.checkedAt) > clock.getTime() || Date.parse(money.checkedAt) < clock.getTime() - 5000
          || Date.parse(money.expiresAt) <= clock.getTime() || Date.parse(money.expiresAt) > clock.getTime() + 20000) throw conflict();
        proof = money; expires = Date.parse(money.expiresAt);
      }
      const clock = (await client.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
      if (Date.parse(row.specification.expiresAt) <= clock.getTime()) throw conflict();
      const dispatchId = randomUUID(), until = new Date(Math.min(expires, Date.parse(row.specification.expiresAt)));
      await client.query("UPDATE campaign_control_operations SET state=\'dispatch_possible\',dispatch_id=$3,dispatch_until=$4,admission=$5,updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2",
        [id, owner, dispatchId, until, JSON.stringify(proof)]);
      return { dispatchId, until };
    });
  }

  async transmit(owner: string, id: string, dispatchId: string): Promise<void> {
    await transaction(this.pool, async client => {
      await lockOwner(client, owner); const row = await this.row(client, owner, id);
      const current = await this.context(client, owner, row.execution_id, Number(row.campaign_id), row.id, row.kind === "stop");
      const time = (await client.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
      if (row.state !== "dispatch_possible" || row.dispatch_id !== dispatchId || row.transmitted_at || !row.dispatch_until
        || row.dispatch_until <= time || current.hash !== row.source_hash || (row.kind !== "stop" && process.env.AD_SPENDING_ENABLED !== "true")) throw conflict();
      await this.guardAutomatic(client, owner, row, "transmit");
      await client.query("UPDATE campaign_control_operations SET transmitted_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2", [id, owner]);
    });
  }

  async receipt(owner: string, id: string, outcome: PeriodControlOutcome | { state: "changed"; requestHash: string }) {
    return transaction(this.pool, async client => {
      await lockOwner(client, owner); const row = await this.row(client, owner, id);
      if (outcome.requestHash !== row.request_hash) throw conflict();
      const evidenceHash = hash(outcome);
      await client.query("INSERT INTO campaign_control_receipts(id,operation_id,outcome,evidence,evidence_hash) VALUES($1,$2,$3,$4,$5) ON CONFLICT(operation_id,evidence_hash) DO NOTHING",
        [randomUUID(), id, outcome.state, JSON.stringify(outcome), evidenceHash]);
      if (["verified", "rejected", "cancelled", "stale"].includes(row.state)) return view(row);
      let state: State = outcome.state === "changed" ? "stale" : outcome.state;
      if (state === "verified") {
        try { const current = await this.context(client, owner, row.execution_id, Number(row.campaign_id), row.id, row.kind === "stop"); if (current.hash !== row.source_hash) state = "stale"; }
        catch (error) { if (error instanceof DomainError) state = "stale"; else throw error; }
      }
      if (["pending", "unknown"].includes(state) && !row.dispatch_id) throw conflict();
      if (state === "verified" && row.kind === "launch") {
        await client.query("UPDATE budget_plans SET status=\'active\' WHERE id=$1 AND owner_id=$2 AND status IN (\'draft\',\'paused\')", [row.plan_id, owner]);
      }
      const updated = (await client.query<Row>("UPDATE campaign_control_operations SET state=$3,blocked_reason=NULL,next_check_at=clock_timestamp()+interval '1 minute',updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2 RETURNING *", [id, owner, state])).rows[0]!;
      await recordEvent(client, owner, row.business_id, `campaign-control:result:${id}:${state}`, "campaign_control_result",
        state === "verified" ? `${row.kind === "stop" ? "Остановка кампании подтверждена" : row.kind === "moderate" ? "Объявление одобрено" : row.kind === "launch" ? "Кампания работает" : row.kind === "increase" ? "Повышенный лимит подтверждён" : "Прежний лимит восстановлен"} в Яндексе. ${row.explanation}`
          : state === "rejected" ? "Яндекс отклонил изменение. Повторная отправка не выполнялась."
            : state === "stale" ? "Настройки или доступ изменились. Нужна новая проверка."
              : "Результат изменения ещё проверяется. Повторная отправка запрещена.", { controlId: id, campaignId: row.campaign_id, state });
      return view(updated);
    });
  }

  async next(): Promise<{ id: string; owner: string } | null> {
    return transaction(this.pool, async client => {
      const row = (await client.query<{ id: string; owner_id: string }>("SELECT c.id,c.owner_id FROM campaign_control_operations c WHERE (c.state IN (\'prepared\',\'dispatch_possible\',\'unknown\',\'pending\') OR (c.kind=\'moderate\' AND c.state=\'verified\' AND NOT EXISTS(SELECT 1 FROM campaign_control_operations child WHERE child.launch_after=c.id))) AND c.next_check_at<=clock_timestamp() ORDER BY c.next_check_at,c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED")).rows[0];
      if (!row) return null;
      await client.query("UPDATE campaign_control_operations SET next_check_at=clock_timestamp()+interval \'3 minutes\' WHERE id=$1", [row.id]);
      return { id: row.id, owner: row.owner_id };
    });
  }

  async defer(owner: string, id: string, reason: Row["blocked_reason"], seconds = 60) {
    if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 3600) throw new DomainError("Неверный срок повторной проверки.");
    return transaction(this.pool, async client => {
      await lockOwner(client, owner); const row = await this.row(client, owner, id);
      if (!["prepared", "dispatch_possible", "unknown", "pending"].includes(row.state) && !(row.kind === "moderate" && row.state === "verified")) return view(row);
      const updated = (await client.query<Row>("UPDATE campaign_control_operations SET blocked_reason=$3,next_check_at=clock_timestamp()+$4*interval \'1 second\',updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2 RETURNING *", [id, owner, reason, seconds])).rows[0]!;
      return view(updated);
    });
  }

  async cancel(owner: string, id: string) {
    return transaction(this.pool, async client => {
      await lockOwner(client, owner); const row = await this.row(client, owner, id);
      if (row.state === "cancelled") return view(row);
      if (row.state !== "prepared") throw new DomainError("Действие уже передано или выполнено. Для возврата нужно отдельное изменение.", 409);
      const updated = (await client.query<Row>("UPDATE campaign_control_operations SET state='cancelled',updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2 RETURNING *", [id, owner])).rows[0]!;
      await recordEvent(client, owner, row.business_id, `campaign-control:cancelled:${id}`, "campaign_control_cancelled", "Подготовленное изменение отменено до отправки в Яндекс.", { controlId: id });
      return view(updated);
    });
  }
}
