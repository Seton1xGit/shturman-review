import { z } from "zod";
import type { PoolClient } from "pg";
import type { financialControlSource } from "./financial-plans";
import { DomainError } from "../errors";
import { decryptToken } from "../auth/token-crypto";
import type { DirectConfiguration } from "../connections/direct";
import { DirectClient } from "../integrations/yandex-direct";
import { DirectFinancials } from "../integrations/direct-financials";
import { DirectCampaignInventory } from "../integrations/direct-campaign-inventory";
import { executionCampaignSchema, type ExecutionCampaign } from "./execution-store";
import { directBudgetConstraints } from "./direct-budget-policy";
import { todayInTimeZone } from "./budget-plan";
import type { ControlFinancialGate } from "./control-operations";
import type { PeriodControlPlan } from "../integrations/direct-period-control";

const verifiedTerms = z.object({ version: z.literal(1), accounts: z.array(z.object({
  clientId: z.string().regex(/^[1-9]\d{0,15}$/), policyId: z.string().min(1).max(200),
  countryId: z.literal(225), currency: z.literal("RUB"), type: z.literal("CLIENT"), vatBasisPoints: z.literal(2200),
  grossMultiplierBasisPoints: z.number().int().min(12200).max(100000),
  verifiedOn: z.iso.date(), validThrough: z.iso.date(),
  evidenceUrl: z.url().refine(value => { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash; }),
  evidenceSha256: z.string().regex(/^[a-f0-9]{64}$/), contractReference: z.string().trim().min(1).max(200),
}).strict()).max(100) }).strict();

/** Issuer/contract evidence is configured by the service operator. Absence of an
 * extra fee in a web search never creates a zero-fee policy automatically. */
export function readVerifiedDirectTerms(env: Record<string, string | undefined> = process.env) {
  const raw = env.YANDEX_DIRECT_VERIFIED_TERMS;
  if (!raw) return null;
  if (Buffer.byteLength(raw) > 65536) throw new DomainError("Слишком большой список подтверждённых условий Директа.", 503);
  let parsed: z.infer<typeof verifiedTerms>;
  try { parsed = verifiedTerms.parse(JSON.parse(raw)); }
  catch { throw new DomainError("Не удалось прочитать подтверждённые условия оплаты Директа.", 503); }
  if (new Set(parsed.accounts.map(item => item.clientId)).size !== parsed.accounts.length
    || parsed.accounts.some(item => item.verifiedOn > item.validThrough)) throw new DomainError("Условия оплаты Директа противоречат друг другу.", 503);
  return parsed;
}

function allocation(campaign: ExecutionCampaign) {
  const values = [campaign.UnifiedCampaign.BiddingStrategy.Search, campaign.UnifiedCampaign.BiddingStrategy.Network];
  const active = values.filter(item => item.BiddingStrategyType === "WB_MAXIMUM_CLICKS");
  if (active.length !== 1 || active[0]!.BiddingStrategyType !== "WB_MAXIMUM_CLICKS") throw new DomainError("Не подтверждён периодный предел кампании.", 409);
  const period = active[0]!.WbMaximumClicks.CustomPeriodBudget;
  if (period.AutoContinue !== "NO" || period.StartDate !== campaign.StartDate || period.EndDate !== campaign.EndDate) throw new DomainError("Продление рекламного периода не разрешено.", 409);
  return { netMicros: BigInt(period.SpendLimit), channel: campaign.UnifiedCampaign.BiddingStrategy.Search.BiddingStrategyType === "WB_MAXIMUM_CLICKS" ? "search" as const : "network" as const };
}

export type ControlBudgetIdentity = { ownerId: string; planId: string; executionId: string; campaignId: string;
  connectionId: string; connectionVersion: string; clientId: string; phase: "moderate" | "manage"; proposedCampaign?: ExecutionCampaign; ignoreControlId?: string };

/** Read-only assessment; it cannot grant a transport permit or change the owner's reservation. */
export async function assessControlBudget(db: PoolClient, identity: ControlBudgetIdentity,
  source: Awaited<ReturnType<typeof financialControlSource>>, config: DirectConfiguration, fetcher: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env) {
    const terms = readVerifiedDirectTerms(env);
    if (!terms?.accounts.length) throw new DomainError("Условия оплаты кабинета ещё не подтверждены.", 409);
    const time = (await db.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
    const today = todayInTimeZone(source.current.timeZone, time), policy = terms.accounts.find(item => item.clientId === identity.clientId);
    if (!policy || today < policy.verifiedOn || today > policy.validThrough || source.current.endsOn > policy.validThrough
      || (identity.phase !== "moderate" && today < source.current.startsOn) || today > source.current.endsOn) throw new DomainError("Для этого кабинета и периода условия оплаты ещё не подтверждены.", 409);
    const connection = (await db.query<{ id: string; tokens_envelope: string }>(`SELECT id,tokens_envelope FROM direct_connections
      WHERE owner_id=$1 AND id=$2 AND publication_version=$3 AND client_id=$4 AND currency='RUB' AND account_type='CLIENT'
      AND status='connected' AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp()) FOR SHARE`,
      [identity.ownerId, identity.connectionId, identity.connectionVersion, identity.clientId])).rows[0];
    if (!connection) throw new DomainError("Подключение рекламного кабинета изменилось.", 409);
    const token = z.object({ accessToken: z.string().min(1) }).parse(JSON.parse(decryptToken(connection.tokens_envelope,
      `${identity.ownerId}:direct:tokens:${connection.id}`, config.encryptionKey)));
    const readOnly: typeof fetch = (url, init) => {
      const target = new URL(String(url));
      if (target.origin !== "https://api.direct.yandex.com" || target.search || target.hash || init?.method !== "POST"
        || !["/json/v501/clients", "/json/v501/dictionaries", "/json/v501/campaigns"].includes(target.pathname)
        || JSON.parse(String(init.body)).method !== "get") throw new DomainError("При проверке денег разрешено только чтение Директа.", 409);
      return fetcher(url, init);
    };
    const direct = new DirectClient({ token: token.accessToken, fetcher: readOnly }), current = await new DirectFinancials(direct).read(identity.clientId);
    if (current.countryId !== policy.countryId || current.currency !== policy.currency || current.type !== policy.type
      || current.vat.raw !== policy.vatBasisPoints / 100) throw new DomainError("Сведения кабинета не совпали с подтверждёнными условиями оплаты.", 409);
    const bounds = directBudgetConstraints(current, { startsOn: source.current.startsOn, endsOn: source.current.endsOn, today }, today >= source.current.startsOn);
    const campaigns = (await db.query<{ execution_id: string; campaign_id: string; params: { Campaigns: unknown[] } }>(`SELECT e.id execution_id,s.provider_id::text campaign_id,s.params
      FROM campaign_executions e JOIN campaign_financial_plans f ON f.id=e.financial_plan_id
      JOIN campaign_execution_steps s ON s.execution_id=e.id AND s.kind='create_campaign' AND s.state='verified'
      WHERE f.owner_id=$1 AND f.plan_id=$2 AND e.mode='financial_drafts' ORDER BY e.id,s.ordinal FOR SHARE OF e,f,s`,
      [identity.ownerId, identity.planId])).rows;
    if ((await db.query(`SELECT 1 FROM campaign_executions e JOIN campaign_financial_plans f ON f.id=e.financial_plan_id
      JOIN campaign_execution_steps s ON s.execution_id=e.id AND s.kind='create_campaign'
      WHERE e.owner_id=$1 AND f.plan_id=$2 AND e.mode='financial_drafts'
        AND (s.state<>'verified' OR s.observations_pending) AND (s.dispatch_id IS NOT NULL OR s.provider_id IS NOT NULL OR s.observations_pending) LIMIT 1`,
      [identity.ownerId, identity.planId])).rowCount) throw new DomainError("Одна из кампаний ещё не сверена. Увеличение бюджета запрещено.", 409);
    if (!campaigns.length || campaigns.length > 20 || new Set(campaigns.map(item => item.campaign_id)).size !== campaigns.length
      || !campaigns.some(item => item.campaign_id === identity.campaignId && item.execution_id === identity.executionId)) throw new DomainError("Не подтверждён полный состав рекламного бюджета.", 409);
    const inventory = new DirectCampaignInventory(direct);
    let gross = 0n;
    const positions: { campaignId: string; executionId: string; netLimitMicros: string; highestNetMicros: string; grossLiabilityKopecks: string; state: string; status: string; channel: "search" | "network" }[] = [];
    for (const campaign of campaigns) {
      if (campaign.params.Campaigns.length !== 1) throw new DomainError("Неполные сведения о кампании.", 409);
      const initial = executionCampaignSchema.parse(campaign.params.Campaigns[0]);
      const changes = (await db.query<{ specification: PeriodControlPlan }>(`SELECT specification FROM campaign_control_operations
        WHERE owner_id=$1 AND plan_id=$2 AND campaign_id=$3 AND (dispatch_id IS NOT NULL OR state='verified') AND ($4::uuid IS NULL OR id<>$4) ORDER BY created_at,id FOR SHARE`,
        [identity.ownerId, identity.planId, campaign.campaign_id, identity.ignoreControlId ?? null])).rows;
      const held = [initial, ...changes.flatMap(item => [item.specification.before, item.specification.after])];
      const live = await inventory.byId(Number(campaign.campaign_id));
      const liveKnown = live && held.find(item => inventory.matches(live, item, "RUB"));
      if (!live || !liveKnown) throw new DomainError("Фактические настройки одной из кампаний изменились.", 409);
      // Lowering a configured limit never releases its old possible liability here.
      const candidates = [...held, ...(campaign.campaign_id === identity.campaignId && identity.proposedCampaign ? [identity.proposedCampaign] : [])];
      let highest = 0n;
      for (const candidate of candidates) {
        if (candidate.StartDate !== source.current.startsOn || candidate.EndDate !== source.current.endsOn) throw new DomainError("Обнаружен другой расходный период.", 409);
        const cap = allocation(candidate);
        if (!current.channels.includes(cap.channel) || cap.netMicros < bounds.minimumNetKopecks * 10000n || cap.netMicros > bounds.maximumNetKopecks * 10000n) throw new DomainError("Лимит кампании выходит за актуальные ограничения Яндекса.", 409);
        if (cap.netMicros > highest) highest = cap.netMicros;
      }
      const liability = grossLiabilityKopecks(highest, policy.grossMultiplierBasisPoints), active = allocation(liveKnown);
      positions.push({ campaignId: campaign.campaign_id, executionId: campaign.execution_id, netLimitMicros: active.netMicros.toString(),
        highestNetMicros: highest.toString(), grossLiabilityKopecks: liability.toString(), state: live.State, status: live.Status, channel: active.channel });
      gross += liability;
    }
    if (gross > BigInt(source.current.limitKopecks)) throw new DomainError("Для увеличения нет свободной части уже выделенного бюджета. Общую сумму не повышаем.", 409);
    const clock = (await db.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;

    return { policy: structuredClone(policy), financials: current, bounds, positions, totalLiabilityKopecks: gross.toString(),
      checkedAt: clock.toISOString(), expiresAt: new Date(clock.getTime() + 20000).toISOString() };
}

export function grossLiabilityKopecks(netMicros: bigint, multiplierBasisPoints: number): bigint {
  if (netMicros < 0n || netMicros > 9223372036854775807n || !Number.isSafeInteger(multiplierBasisPoints) || multiplierBasisPoints < 12200 || multiplierBasisPoints > 100000) throw new DomainError("Не подтверждён состав начислений.", 409);
  return (netMicros * BigInt(multiplierBasisPoints) + 99999999n) / 100000000n;
}

export function controlFinancialGate(config: DirectConfiguration | null, fetcher: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env): ControlFinancialGate | undefined {
  if (!config) return undefined;
  return async (db, operation, source) => {
    const assessment = await assessControlBudget(db, { ownerId: operation.owner_id, planId: operation.plan_id,
      executionId: operation.execution_id, campaignId: operation.campaign_id, connectionId: operation.connection_id,
      connectionVersion: operation.connection_version, clientId: operation.client_id,
      phase: operation.kind === "moderate" ? "moderate" : "manage", proposedCampaign: operation.specification.after }, source, config, fetcher, env);
    return { version: 1, policyId: assessment.policy.policyId, sourceHash: operation.source_hash, requestHash: operation.request_hash,
      planId: operation.plan_id, clientId: operation.client_id, limitKopecks: source.current.limitKopecks,
      totalLiabilityKopecks: assessment.totalLiabilityKopecks, checkedAt: assessment.checkedAt, expiresAt: assessment.expiresAt };
  };
}
