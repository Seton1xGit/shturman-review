import type { Pool } from "pg";
import { transaction } from "../db";
import { DomainError } from "../errors";
import type { MetrikaConfiguration } from "../connections/metrika";
import { MetrikaClient, MetrikaError } from "../integrations/metrika";
import { failJob, finishJob, renewJob, type Job } from "../jobs/store";
import { CustomerAttributionSourceChecks } from "./customer-attribution-source-checks";

type Options = { signal?: AbortSignal; maxRunMs?: number; renewEveryMs?: number };
export class CustomerAttributionSourceWorker {
  constructor(private readonly pool: Pool, private readonly config: MetrikaConfiguration | null, private readonly fetcher: typeof fetch = fetch, private readonly options: Options = {}) {
    for (const n of [options.maxRunMs ?? 60000, options.renewEveryMs ?? 15000]) if (!Number.isSafeInteger(n) || n < 1 || n > 120000) throw new RangeError("Неверный срок проверки доступа");
  }
  async run(job: Job) {
    if (job.kind !== "customer_attribution_source") throw new DomainError("Неверная задача проверки доступа.", 400);
    if (!this.config) { await failJob(this.pool, job); return false; }
    const service = new CustomerAttributionSourceChecks(this.pool, this.config.encryptionKey), controller = new AbortController();
    const signal = this.options.signal ? AbortSignal.any([controller.signal, this.options.signal]) : controller.signal;
    const deadline = setTimeout(() => controller.abort(new Error("Source-check deadline")), this.options.maxRunMs ?? 60000);
    let pulse: Promise<void> | undefined, readId: string | undefined;
    const timer = setInterval(() => {
      if (pulse || signal.aborted) return;
      pulse = renewJob(this.pool, job).then(ok => { if (!ok) throw Error("Source-check lease lost"); }).catch(error => controller.abort(error)).finally(() => { pulse = undefined; });
    }, this.options.renewEveryMs ?? 15000);
    try {
      signal.throwIfAborted(); const grant = await service.preflight(job);
      if (grant.kind === "done") return await finishJob(this.pool, job);
      readId = (await service.allowRead(job)).id;
      const base = `/management/v1/counter/${grant.counterId}`;
      const fetcher: typeof fetch = async (input, init) => {
        signal.throwIfAborted(); if (!await renewJob(this.pool, job)) throw Error("Source-check lease lost");
        const current = await service.preflight(job);
        if (current.kind !== "ready" || current.sourceHash !== grant.sourceHash) throw new DomainError("Разрешение проверки доступа изменилось.", 409);
        const url = new URL(input instanceof Request ? input.url : String(input)), method = init?.method ?? (input instanceof Request ? input.method : "GET");
        if (method !== "GET" || url.origin !== "https://api-metrika.yandex.net" || ![base, base + "/goals"].includes(url.pathname)) throw new DomainError("Разрешено только чтение прежнего счётчика и целей.", 409);
        signal.throwIfAborted(); return this.fetcher(input, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
      };
      const client = new MetrikaClient({ token: grant.token, fetcher }), counter = await client.counter(grant.counterId), goals = await client.goals(grant.counterId);
      const result = await service.observe(job, readId, { kind: "response", counter, goals }, !signal.aborted);
      if (!result.accepted || signal.aborted) { await failJob(this.pool, job); return false; }
      return await finishJob(this.pool, job);
    } catch (error) {
      const denied = error instanceof MetrikaError && ["unauthorized", "forbidden"].includes(error.code);
      if (readId) {
        const result = await service.observe(job, readId, { kind: denied ? "denied" : "unknown" }, !signal.aborted);
        if (denied && result.accepted && !signal.aborted) return await finishJob(this.pool, job);
      }
      await transaction(this.pool, async db => {
        if (!await failJob(db, job)) return;
        if (error instanceof MetrikaError && error.code === "quota") await db.query("UPDATE jobs SET run_after=GREATEST(run_after,clock_timestamp()+make_interval(secs=>$2)) WHERE id=$1 AND state='pending'", [job.id, Math.min(3600, Math.max(60, error.retryAfterSeconds ?? 60))]);
      });
      return false;
    } finally { clearTimeout(deadline); clearInterval(timer); await pulse; }
  }
}
