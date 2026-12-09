import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { DirectConfiguration } from "../connections/direct";
import { DomainError } from "../errors";
import { renewJob, type Job } from "../jobs/store";
import { CampaignPreparations } from "./preparations";
import { CampaignExecutionStore } from "./execution-store";
import { CampaignExecutor } from "./execution";
import { preparePublication } from "./publications";

const payload = z.object({ preparationId: z.uuid() }).strict();
type Options = { maxRunMs?: number; renewEveryMs?: number; signal?: AbortSignal };

/** Drives saved operations only. Neither moderation nor paid delivery is part of this worker. */
export class CampaignPreparationWorker {
  private readonly maxRunMs: number;
  private readonly renewEveryMs: number;
  constructor(private readonly pool: Pool, private readonly config: DirectConfiguration | null,
    private readonly fetcher: typeof fetch = fetch, private readonly options: Options = {}) {
    this.maxRunMs = options.maxRunMs ?? 300000;
    this.renewEveryMs = options.renewEveryMs ?? 15000;
    if (!Number.isSafeInteger(this.maxRunMs) || this.maxRunMs < 1 || this.maxRunMs > 300000 ||
        !Number.isSafeInteger(this.renewEveryMs) || this.renewEveryMs < 1 || this.renewEveryMs > 15000) throw new RangeError("Неверные сроки фоновой подготовки");
  }

  async run(job: Job): Promise<boolean> {
    if (job.kind !== "campaign_prepare") throw new DomainError("Неверный вид фоновой задачи.", 400);
    const { preparationId } = payload.parse(job.payload), preparations = new CampaignPreparations(this.pool);
    const controller = new AbortController();
    const signal = this.options.signal ? AbortSignal.any([controller.signal, this.options.signal]) : controller.signal;
    const deadline = setTimeout(() => controller.abort(new Error("Preparation time limit exceeded")), this.maxRunMs);
    let executionId: string | undefined, leaseToken: string | undefined, pulse: Promise<void> | undefined;
    const guard = async (client: PoolClient) => {
      signal.throwIfAborted();
      await preparations.guard(client, job.owner_id, preparationId, job);
      signal.throwIfAborted();
    };
    const journal = new CampaignExecutionStore(this.pool, guard);
    const fetcher: typeof fetch = async (url, init) => {
      signal.throwIfAborted();
      return this.fetcher(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
    };
    const executor = new CampaignExecutor(this.pool, this.config, fetcher, guard, { growthReserveBasisPoints: 2000 });
    const renew = setInterval(() => {
      if (pulse || signal.aborted) return;
      pulse = (async () => {
        if (!await renewJob(this.pool, job)) throw new Error("Preparation job lease lost");
        signal.throwIfAborted();
        if (executionId && leaseToken && !await journal.renew(job.owner_id, executionId, leaseToken)) throw new Error("Preparation execution lease lost");
      })().catch(error => { controller.abort(error); }).finally(() => { pulse = undefined; });
    }, this.renewEveryMs);
    const check = async (patch: unknown = {}) => {
      signal.throwIfAborted();
      const result = await preparations.advance(job.owner_id, preparationId, job, patch);
      signal.throwIfAborted(); return result;
    };
    try {
      let current = await check({ state: "checking" });
      const publication = await preparePublication(this.pool, job.owner_id, { draftId: current.row.draft_id,
        expectedRevision: current.row.draft_revision, connectionId: current.source.connectionId, operationId: current.row.publication_operation_id }, guard);
      if (publication.state !== "prepared") throw new DomainError("Сохранённая публикация устарела.", 409);
      current = await check({ publicationId: publication.id });
      const financial = await executor.prepareFinancialPlan(job.owner_id, { publicationId: publication.id, operationId: current.row.financial_operation_id });
      if (financial.state !== "awaiting_charges") throw new DomainError("Финансовая подготовка устарела или отменена.", 409);
      current = await check({ financialPlanId: financial.id, state: "preparing" });
      const execution = await journal.prepareFinancialDrafts(job.owner_id, { financialPlanId: financial.id, operationId: current.row.execution_operation_id });
      await check({ executionId: execution.id });
      executionId = execution.id;
      leaseToken = (await journal.claim(job.owner_id, executionId)).leaseToken;
      const runStep = async (stepId: string) => {
        await check();
        const result = await executor.step(job.owner_id, executionId!, stepId, leaseToken!);
        const step = result.steps.find(item => item.id === stepId);
        if (step?.state !== "verified" || step.needsReconciliation) throw new DomainError("Результат операции требует сверки. Повторное создание запрещено.", 409);
      };
      const creations = execution.steps.filter(step => step.kind === "create_campaign");
      for (const creation of creations) await runStep(creation.id);
      for (const creation of creations) {
        await check();
        const groups = await journal.prepareDraftGroup(job.owner_id, executionId, creation.channel, leaseToken);
        await runStep(groups.steps.find(step => step.channel === creation.channel && step.kind === "create_draft_group")!.id);
        await check();
        const content = await executor.prepareDraftContent(job.owner_id, executionId, creation.channel, leaseToken);
        for (const kind of ["configure_autotargeting", "create_draft_ad"]) {
          const step = content.steps.find(item => item.channel === creation.channel && item.kind === kind);
          if (!step) throw new DomainError("Подготовка материалов неполная.", 409);
          await runStep(step.id);
        }
      }
      await check();
      const verified = await executor.verifyFinancialDrafts(job.owner_id, executionId, leaseToken);
      signal.throwIfAborted();
      return await journal.finishFinancialDrafts(job.owner_id, executionId, leaseToken, verified.signature,
        client => preparations.complete(client, job.owner_id, preparationId, job, executionId!, () => signal.throwIfAborted()));
    } catch {
      await preparations.attention(job.owner_id, preparationId, job);
      return false;
    } finally {
      clearTimeout(deadline); clearInterval(renew);
      await pulse;
      if (executionId && leaseToken) await journal.release(job.owner_id, executionId, leaseToken);
    }
  }
}
