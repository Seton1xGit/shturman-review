import type { Pool } from "pg";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { eligibleCounters, type MetrikaConfiguration } from "../connections/metrika";
import { MetrikaClient, MetrikaError } from "../integrations/metrika";
import { MetrikaManagement } from "../integrations/metrika-management";
import { MetrikaOffline } from "../integrations/metrika-offline";
import { failJob, finishJob, renewJob, requireJobLease, type Job } from "../jobs/store";
import { CustomerAttribution, recoverFailedAttributionChecks } from "./customer-attribution";

type Options = { signal?: AbortSignal; maxRunMs?: number; renewEveryMs?: number };
export class CustomerAttributionWorker {
  constructor(private readonly pool: Pool, private readonly config: MetrikaConfiguration | null, private readonly fetcher: typeof fetch = fetch, private readonly options: Options = {}) {
    for (const value of [options.maxRunMs ?? 60000, options.renewEveryMs ?? 15000]) if (!Number.isSafeInteger(value) || value < 1 || value > 120000) throw new RangeError("Неверный срок проверки оплаты");
  }
  private async retry(job: Job, error?: unknown) {
    await transaction(this.pool, async db => {
      if (!await failJob(db, job)) return;
      if (error instanceof MetrikaError && error.code === "quota") await db.query("UPDATE jobs SET run_after=GREATEST(run_after,clock_timestamp()+make_interval(secs=>$2)) WHERE id=$1 AND state='pending'", [job.id, Math.min(3600, Math.max(60, error.retryAfterSeconds ?? 60))]);
    });
    await recoverFailedAttributionChecks(this.pool, 1, job);
  }
  private async wait(job: Job) {
    await transaction(this.pool, async db => {
      await requireJobLease(db, job);
      await db.query("UPDATE jobs SET state='pending',attempts=0,run_after=clock_timestamp()+interval '60 seconds',lease_token=NULL,lease_until=NULL,finished_at=NULL,last_error=NULL WHERE id=$1 AND owner_id=$2 AND kind=$3 AND state='running' AND lease_token=$4 AND lease_until>clock_timestamp()", [job.id, job.owner_id, job.kind, job.lease_token]);
    });
  }
  async run(job: Job) {
    if (job.kind !== "customer_attribution") throw new DomainError("Неверная задача проверки оплаты.", 400);
    if (!this.config) { await failJob(this.pool, job); await recoverFailedAttributionChecks(this.pool, 1, job); return false; }
    const service = new CustomerAttribution(this.pool, this.config.encryptionKey), controller = new AbortController();
    const signal = this.options.signal ? AbortSignal.any([controller.signal, this.options.signal]) : controller.signal;
    const deadline = setTimeout(() => controller.abort(new Error("Attribution read deadline")), this.options.maxRunMs ?? 60000);
    let pulse: Promise<void> | undefined, readId: string | undefined, business: string | undefined;
    const timer = setInterval(() => {
      if (pulse || signal.aborted) return;
      pulse = renewJob(this.pool, job).then(ok => { if (!ok) throw Error("Attribution lease lost"); }).catch(error => controller.abort(error)).finally(() => { pulse = undefined; });
    }, this.options.renewEveryMs ?? 15000);
    try {
      signal.throwIfAborted(); const grant = await service.preflight(job);
      if (grant.kind === "done") return await finishJob(this.pool, job);
      if (grant.kind === "attention") return false;
      business = (job.payload as { businessId: string }).businessId;
      const base = `/management/v1/counter/${grant.counterId}`;
      const fetcher: typeof fetch = async (input, init) => {
        signal.throwIfAborted(); if (!await renewJob(this.pool, job)) throw Error("Attribution lease lost");
        const source = await service.preflight(job); if (source.kind !== "ready") throw new DomainError("Проверка больше не разрешена.", 409);
        const url = new URL(input instanceof Request ? input.url : String(input)), method = init?.method ?? (input instanceof Request ? input.method : "GET");
        if (method !== "GET" || url.origin !== "https://api-metrika.yandex.net" || ![base, base + "/goals", base + `/offline_conversions/uploading/${grant.uploadId}`].includes(url.pathname)) throw new DomainError("Разрешено только чтение собственной загрузки.", 409);
        signal.throwIfAborted(); return this.fetcher(input, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
      };
      const counter = await new MetrikaClient({ token: grant.token, fetcher }).counter(grant.counterId);
      if (eligibleCounters([counter], grant.website).length !== 1 || counter.time_zone_name !== grant.timeZone) throw new DomainError("Счётчик оплаты требует повторной проверки.", 409);
      await new MetrikaManagement({ token: grant.token, fetcher }).verifyActionGoal(grant.goalId, { counterId: grant.counterId, eventName: grant.eventName, name: "Первый оплаченный новый клиент — Штурман" });
      signal.throwIfAborted(); readId = (await service.allowRead(job)).id;
      const response = await new MetrikaOffline(grant.token, fetcher).get(grant.counterId, grant.uploadId);
      const result = await service.observe(job.owner_id, business, readId, response, !signal.aborted);
      if (signal.aborted || !result.accepted) { await this.retry(job, new MetrikaError("invalid_response")); return false; }
      if (result.state === "waiting") { await this.wait(job); return false; }
      return await finishJob(this.pool, job);
    } catch (error) {
      if (readId && business) await service.observe(job.owner_id, business, readId, null, false);
      await this.retry(job, error); return false;
    } finally { clearTimeout(deadline); clearInterval(timer); await pulse; }
  }
}
