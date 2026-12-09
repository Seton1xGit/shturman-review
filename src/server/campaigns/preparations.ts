import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { campaignPreparationSchema, type CampaignPreparation } from "../../lib/campaign-preparation";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import { requireJobLease, finishJob, failJob, type Job } from "../jobs/store";
import { publicationPreparationSource } from "./publications";
import { financialDraftSource } from "./financial-plans";
import { directBudgetPolicy } from "./direct-budget-policy";
import { todayInTimeZone } from "./budget-plan";

const startInput = z.object({ planId: z.uuid(), expectedDraftRevision: z.number().int().positive().max(2147483647), operationId: z.uuid() }).strict();
const changed = () => new DomainError("Настройки изменились. Проверьте бизнес, текст, город и подключение аналитики.", 409);
type Row = {
  id: string; owner_id: string; plan_id: string; business_id: string; draft_id: string; draft_revision: number;
  operation_id: string; source_hash: string; publication_operation_id: string; financial_operation_id: string; execution_operation_id: string;
  job_id: string; generation: number; publication_id: string | null; financial_plan_id: string | null; execution_id: string | null;
  state: Exclude<CampaignPreparation["state"], "not_started">; cancel_requested: boolean; reason: string | null; updated_at: Date;
};
type Budget = { id: string; business_id: string; reserved_kopecks: string; settled_kopecks: string };

async function budget(client: PoolClient, owner: string, planId: string, exclusive = false): Promise<Budget> {
  if (!(await client.query(`SELECT id FROM "user" WHERE id=$1 FOR ${exclusive ? "UPDATE" : "KEY SHARE"}`, [owner])).rowCount)
    throw new DomainError("Владелец не найден.", 404);
  const row = (await client.query<Budget>("SELECT id,business_id,reserved_kopecks::text,settled_kopecks::text FROM budget_plans WHERE id=$1 AND owner_id=$2 FOR UPDATE", [planId, owner])).rows[0];
  if (!row) throw new DomainError("Бюджет не найден.", 404);
  return row;
}

async function source(client: PoolClient, owner: string, plan: Budget, revision?: number) {
  const business = (await client.query<{ analytics_site_version: string }>("SELECT analytics_site_version FROM businesses WHERE id=$1 AND owner_id=$2 FOR SHARE", [plan.business_id, owner])).rows[0];
  const draft = (await client.query<{ id: string; revision: number }>("SELECT id,revision FROM campaign_drafts WHERE plan_id=$1 AND owner_id=$2 FOR SHARE", [plan.id, owner])).rows[0];
  if (!draft || !business) throw new DomainError("Сохраните и подтвердите текст объявления для этого бюджета.", 409);
  await client.query("SELECT id FROM direct_connections WHERE owner_id=$1 FOR SHARE", [owner]);
  await client.query("SELECT business_id FROM business_direct_regions WHERE business_id=$1 AND owner_id=$2 FOR SHARE", [plan.business_id, owner]);
  const publication = await publicationPreparationSource(client, owner, draft.id, revision ?? draft.revision);
  const analytics = (await client.query<{ id: string; counter_id: string; site: string; time_zone_name: string; permission: string; verified_at: Date; token_expires_at: Date | null; token_hash: string }>(`SELECT id,counter_id::text,site,time_zone_name,permission,verified_at,token_expires_at,
    encode(sha256(convert_to(tokens_envelope,'UTF8')),'hex') token_hash FROM metrika_connections
    WHERE business_id=$1 AND owner_id=$2 AND status='connected' AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp()) FOR SHARE`, [plan.business_id, owner])).rows[0];
  if (!analytics) throw new DomainError("Подключите действующий счётчик Метрики для этого бизнеса.", 409);
  const today = todayInTimeZone(analytics.time_zone_name);
  if (today < directBudgetPolicy.reviewedOn || today > directBudgetPolicy.validThrough ||
      publication.snapshot.budget.startsOn <= today || publication.snapshot.budget.endsOn > directBudgetPolicy.validThrough)
    throw new DomainError("Нужен будущий период в пределах действующих правил расчёта. Сохраните новый бюджет с подходящими датами.", 409);
  const goals = (await client.query(`SELECT id,kind,provider_id::text,request_input->>'eventName' event_name FROM analytics_operations
    WHERE business_id=$1 AND owner_id=$2 AND source_id=$3 AND target_counter_id=$4 AND website=$5
    AND kind IN ('check_goal','lead_goal') AND state='verified' ORDER BY kind,id`, [plan.business_id, owner, analytics.id, analytics.counter_id, publication.snapshot.business.website])).rows;
  const sourceHash = createHash("sha256").update(JSON.stringify({ publication: publication.sourceHash, analytics, siteVersion: business.analytics_site_version, goals })).digest("hex");
  return { ...publication, sourceHash, publicationSourceHash: publication.sourceHash };
}

async function intent(client: PoolClient, owner: string, id: string, lock = false): Promise<Row> {
  const row = (await client.query<Row>(`SELECT * FROM campaign_preparations WHERE id=$1 AND owner_id=$2${lock ? " FOR UPDATE" : ""}`, [z.uuid().parse(id), owner])).rows[0];
  if (!row) throw new DomainError("Подготовка рекламы не найдена.", 404);
  return row;
}

async function enqueue(client: PoolClient, owner: string, id: string, generation: number) {
  const jobId = randomUUID();
  await client.query("INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload) VALUES($1,$2,'campaign_prepare',$3,$4)",
    [jobId, owner, `campaign-prepare:${id}:${generation}`, JSON.stringify({ preparationId: id })]);
  return jobId;
}

/** Stores intent and task only. Platform work is deliberately outside these short transactions. */
export class CampaignPreparations {
  constructor(private readonly pool: Pool) {}

  private inTransaction<T>(connection: PoolClient | undefined, action: (client: PoolClient) => Promise<T>): Promise<T> {
    return connection ? action(connection) : transaction(this.pool, action);
  }

  async readIntent(owner: string, id: string, connection?: PoolClient): Promise<CampaignPreparation> {
    return this.inTransaction(connection, async client => {
      const row = await intent(client, owner, id);
      const plan = await budget(client, owner, row.plan_id);
      return this.view(client, owner, plan, row);
    });
  }

  private async view(client: PoolClient, owner: string, plan: Budget, row?: Row): Promise<CampaignPreparation> {
    const blockers: string[] = [];
    let stale = false;
    try {
      const current = await source(client, owner, plan, row?.draft_revision);
      stale = !!row && current.sourceHash !== row.source_hash;
      if (stale) blockers.push(changed().message);
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      blockers.push(error.message); stale = !!row;
    }
    const job = row ? (await client.query<{ state: string }>("SELECT state FROM jobs WHERE id=$1 AND owner_id=$2", [row.job_id, owner])).rows[0] : undefined;
    let state: CampaignPreparation["state"] = row?.cancel_requested ? "cancelled" : stale ? "stale" : row && job?.state === "failed" ? "attention" : row?.state ?? "not_started";
    const reasons: Record<CampaignPreparation["state"], string> = {
      not_started: blockers[0] ?? "Можно проверить настройки и подготовить объявления. Показы ещё не запущены.",
      queued: "Задача сохранена. Страницу можно закрыть. Показы ещё не запущены.",
      checking: "Проверяем сохранённые настройки. Показы ещё не запущены.",
      preparing: "Готовим и сверяем объявления. Показы ещё не запущены.",
      drafts_ready: "Черновики готовы. Показы ещё не запущены.",
      attention: row?.reason ?? "Подготовка остановилась. Повторите проверку; прежние шаги и резерв сохранены.",
      stale: blockers[0] ?? changed().message,
      cancelled: "Подготовка отменена. Это не остановка рекламы и не возврат денег. Состояние резерва показано отдельно.",
    };
    let completed = 0, total = 8;
    if (row?.financial_plan_id) {
      total = Number((await client.query("SELECT jsonb_array_length(snapshot->'requests')*4 total FROM campaign_financial_plans WHERE id=$1 AND owner_id=$2", [row.financial_plan_id, owner])).rows[0]?.total ?? 8);
    }
    if (row?.execution_id) completed = (await client.query("SELECT count(*)::int count FROM campaign_execution_steps WHERE execution_id=$1 AND state='verified' AND NOT observations_pending", [row.execution_id])).rows[0].count;
    if (state === "drafts_ready" && completed !== total) {
      state = "attention";
      reasons.attention = "Получен новый ответ о прежней операции. Нужна повторная сверка; резерв сохранён.";
    }
    return campaignPreparationSchema.parse({ id: row?.id ?? null, planId: plan.id, state, reason: reasons[state], updatedAt: row?.updated_at.toISOString() ?? null,
      progress: { completed, total }, reservedKopecks: plan.reserved_kopecks, canSpend: false,
      canRetry: !!row && !row.cancel_requested && !stale && !!job && ["failed", "succeeded"].includes(job.state),
      canCancel: !!row && !row.cancel_requested, blockers,
      paidRequirements: ["Проверить установку кода сайта и приём обращений.", "Подтвердить данные рекламодателя для маркировки.", "Подтвердить все начисления и отдельное разрешение на платные показы."],
    });
  }

  async read(owner: string, planId: string): Promise<CampaignPreparation> {
    z.uuid().parse(planId);
    return transaction(this.pool, async client => {
      const plan = await budget(client, owner, planId);
      const row = (await client.query<Row>("SELECT * FROM campaign_preparations WHERE plan_id=$1 AND owner_id=$2 ORDER BY active DESC,created_at DESC,id DESC LIMIT 1", [planId, owner])).rows[0];
      return this.view(client, owner, plan, row);
    });
  }

  async start(owner: string, input: unknown, connection?: PoolClient): Promise<CampaignPreparation> {
    const data = startInput.parse(input);
    return this.inTransaction(connection, async client => {
      const plan = await budget(client, owner, data.planId, true);
      const previous = (await client.query<Row>("SELECT * FROM campaign_preparations WHERE owner_id=$1 AND operation_id=$2", [owner, data.operationId])).rows[0];
      if (previous) {
        if (previous.plan_id !== data.planId || previous.draft_revision !== data.expectedDraftRevision) throw changed();
        return this.view(client, owner, plan, previous);
      }
      const current = await source(client, owner, plan, data.expectedDraftRevision);
      if ((await client.query("SELECT id FROM campaign_preparations WHERE plan_id=$1 AND active", [plan.id])).rowCount)
        throw new DomainError("Для этого бюджета уже сохранена подготовка. Откройте её состояние.", 409);
      const publication = (await client.query<{ id: string; operation_id: string }>("SELECT id,operation_id FROM campaign_publications WHERE owner_id=$1 AND draft_id=$2 AND draft_revision=$3 AND source_hash=$4", [owner, current.draftId, current.draftRevision, current.publicationSourceHash])).rows[0];
      const financial = (await client.query<{ id: string; publication_id: string; operation_id: string }>("SELECT id,publication_id,operation_id FROM campaign_financial_plans WHERE owner_id=$1 AND plan_id=$2 AND cancelled_at IS NULL", [owner, plan.id])).rows[0];
      if (financial) {
        if (!publication || financial.publication_id !== publication.id) throw changed();
        await financialDraftSource(client, owner, financial.id);
      } else if (plan.reserved_kopecks !== "0" || plan.settled_kopecks !== "0") {
        throw new DomainError("У бюджета уже есть денежные обязательства. Сначала нужна их сверка.", 409);
      }
      const execution = publication ? (await client.query<{ id: string; operation_id: string; financial_plan_id: string | null; mode: string; active: boolean; cancel_requested: boolean }>("SELECT id,operation_id,financial_plan_id,mode,active,cancel_requested FROM campaign_executions WHERE publication_id=$1 AND owner_id=$2 ORDER BY created_at DESC LIMIT 1", [publication.id, owner])).rows[0] : undefined;
      if (execution && (!financial || execution.mode !== "financial_drafts" || execution.financial_plan_id !== financial.id || !execution.active || execution.cancel_requested))
        throw new DomainError("У бюджета есть другая подготовка на площадке. Нужна сверка прежних шагов.", 409);
      const id = randomUUID(), jobId = await enqueue(client, owner, id, 1);
      const row = (await client.query<Row>(`INSERT INTO campaign_preparations(id,owner_id,plan_id,business_id,draft_id,draft_revision,operation_id,source_hash,
        publication_operation_id,financial_operation_id,execution_operation_id,job_id,publication_id,financial_plan_id,execution_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
        [id, owner, plan.id, plan.business_id, current.draftId, current.draftRevision, data.operationId, current.sourceHash,
          publication?.operation_id ?? randomUUID(), financial?.operation_id ?? randomUUID(), execution?.operation_id ?? randomUUID(), jobId,
          publication?.id ?? null, financial?.id ?? null, execution?.id ?? null])).rows[0]!;
      await recordEvent(client, owner, plan.business_id, `preparation:queued:${id}:1`, "campaign_preparation_queued", "Подготовка объявлений поставлена в очередь. Повтор не создаёт второй бюджет. Показы не запущены.", { preparationId: id, planId: plan.id });
      return this.view(client, owner, plan, row);
    });
  }

  /** Called inside the financial transaction after its domain sources have been locked. */
  async guard(client: PoolClient, owner: string, id: string, job: Job) {
    const identity = await intent(client, owner, id);
    const plan = await budget(client, owner, identity.plan_id);
    const current = await source(client, owner, plan, identity.draft_revision);
    const row = await intent(client, owner, id, true);
    if (row.cancel_requested || row.source_hash !== current.sourceHash || row.job_id !== job.id || job.owner_id !== owner || job.kind !== "campaign_prepare") throw changed();
    await requireJobLease(client, job);
    return { row, source: current };
  }

  /** Server-only stage references. Binding is checked by the database against saved operation IDs. */
  async advance(owner: string, id: string, job: Job, input: unknown = {}) {
    const patch = z.object({ state: z.enum(["checking", "preparing"]).optional(), publicationId: z.uuid().optional(),
      financialPlanId: z.uuid().optional(), executionId: z.uuid().optional() }).strict().parse(input);
    return transaction(this.pool, async client => {
      const current = await this.guard(client, owner, id, job);
      const row = (await client.query<Row>(`UPDATE campaign_preparations SET state=COALESCE($2,state),reason=NULL,
        publication_id=COALESCE($3,publication_id),financial_plan_id=COALESCE($4,financial_plan_id),execution_id=COALESCE($5,execution_id)
        WHERE id=$1 RETURNING *`, [id, patch.state, patch.publicationId, patch.financialPlanId, patch.executionId])).rows[0]!;
      return { row, source: current.source };
    });
  }

  /** Must be called by the journal while its complete verified manifest remains locked. */
  async complete(client: PoolClient, owner: string, id: string, job: Job, executionId: string, assertCurrent?: () => void): Promise<boolean> {
    const current = await this.guard(client, owner, id, job);
    assertCurrent?.();
    if (current.row.execution_id !== z.uuid().parse(executionId) || !await finishJob(client, job)) throw changed();
    await client.query("UPDATE campaign_preparations SET state='drafts_ready',reason=NULL,verified_at=clock_timestamp() WHERE id=$1", [id]);
    await recordEvent(client, owner, current.row.business_id, `preparation:ready:${id}:${current.row.generation}`, "campaign_preparation_ready",
      "Все каналы и объявления подтверждены как черновики. Модерация и платные показы не запущены.", { preparationId: id, planId: current.row.plan_id });
    assertCurrent?.();
    return true;
  }

  /** Failure bookkeeping may stop a stale source, but cannot change a replacement job or cancellation. */
  async attention(owner: string, id: string, job: Job): Promise<boolean> {
    return transaction(this.pool, async client => {
      const identity = await intent(client, owner, id);
      await budget(client, owner, identity.plan_id, true);
      const row = await intent(client, owner, id, true);
      if (row.cancel_requested || row.job_id !== job.id || job.owner_id !== owner || job.kind !== "campaign_prepare") return false;
      if (!await failJob(client, job)) return false;
      await client.query("UPDATE campaign_preparations SET state='attention',verified_at=NULL,reason=$2 WHERE id=$1",
        [id, "Подготовка требует повторной проверки. Сохранённые шаги не потеряны; состояние резерва показано отдельно."]);
      await recordEvent(client, owner, row.business_id, `preparation:attention:${id}:${row.generation}:${job.attempts}`, "campaign_preparation_attention",
        "Подготовка не завершена. Новый запрос создания вместо неизвестного результата не отправлялся; назначена повторная проверка, если остались попытки.",
        { preparationId: id, planId: row.plan_id });
      return true;
    });
  }

  async retry(owner: string, id: string, connection?: PoolClient): Promise<CampaignPreparation> {
    return this.inTransaction(connection, async client => {
      const identity = await intent(client, owner, id);
      const plan = await budget(client, owner, identity.plan_id, true);
      const current = await source(client, owner, plan, identity.draft_revision);
      const row = await intent(client, owner, id, true);
      if (row.cancel_requested || row.source_hash !== current.sourceHash) throw changed();
      const job = (await client.query<{ state: string }>("SELECT state FROM jobs WHERE id=$1 AND owner_id=$2 FOR UPDATE", [row.job_id, owner])).rows[0];
      if (!job || !["succeeded", "failed"].includes(job.state)) throw new DomainError("Предыдущая задача ещё не завершена. Дождитесь её результата.", 409);
      const jobId = await enqueue(client, owner, row.id, row.generation + 1);
      const updated = (await client.query<Row>("UPDATE campaign_preparations SET job_id=$2,generation=generation+1,state='queued',reason=NULL,verified_at=NULL WHERE id=$1 RETURNING *", [row.id, jobId])).rows[0]!;
      await recordEvent(client, owner, plan.business_id, `preparation:queued:${id}:${updated.generation}`, "campaign_preparation_retried", "Назначена повторная проверка прежней подготовки. Прежние шаги и денежный резерв сохранены; показы не включены.", { preparationId: id, planId: plan.id });
      return this.view(client, owner, plan, updated);
    });
  }

  async cancel(owner: string, id: string, connection?: PoolClient): Promise<CampaignPreparation> {
    return this.inTransaction(connection, async client => {
      const identity = await intent(client, owner, id);
      const plan = await budget(client, owner, identity.plan_id, true);
      const row = await intent(client, owner, id, true);
      if (row.cancel_requested) return this.view(client, owner, plan, row);
      await client.query("SELECT id FROM jobs WHERE id=$1 AND owner_id=$2 FOR UPDATE", [row.job_id, owner]);
      await client.query("UPDATE jobs SET state='failed',lease_token=NULL,lease_until=NULL,finished_at=clock_timestamp(),last_error='Подготовка отменена владельцем' WHERE id=$1 AND state IN ('pending','running')", [row.job_id]);
      const cancelled = (await client.query<Row>("UPDATE campaign_preparations SET cancel_requested=true,active=false,state='cancelled',verified_at=NULL WHERE id=$1 RETURNING *", [row.id])).rows[0]!;
      await recordEvent(client, owner, plan.business_id, `preparation:cancelled:${id}`, "campaign_preparation_cancelled", "Владелец отменил фоновую подготовку. Списание не выполнялось; прежние обязательства требуют отдельной сверки и не освобождены автоматически.", { preparationId: id, planId: plan.id });
      return this.view(client, owner, plan, cancelled);
    });
  }
}
