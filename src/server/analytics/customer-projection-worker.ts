import type { Pool } from "pg";
import { eligibleCounters, type MetrikaConfiguration } from "../connections/metrika";
import { DomainError } from "../errors";
import { transaction } from "../db";
import { MetrikaClient, MetrikaError } from "../integrations/metrika";
import { MetrikaManagement, MetrikaMutationRejected } from "../integrations/metrika-management";
import { MetrikaOffline } from "../integrations/metrika-offline";
import { failJob, finishJob, renewJob, type Job } from "../jobs/store";
import { randomUUID } from "node:crypto";
import { AnalyticsOperations } from "./operations";
import { AnalyticsSetup } from "./setup";
import { CustomerProjections } from "./customer-projections";

type Options = { signal?: AbortSignal; maxRunMs?: number; renewEveryMs?: number };
type Grant = Extract<Awaited<ReturnType<CustomerProjections["authorize"]>>, { kind: "send" | "reconcile" }>;
type Upload = Awaited<ReturnType<MetrikaOffline["get"]>>;

/** Sending is authorized by the persistent store; a reclaimed permission only reads the journal. */
export class CustomerProjectionWorker {
  private readonly maxRunMs: number;
  private readonly renewEveryMs: number;
  constructor(private pool: Pool, private config: MetrikaConfiguration | null, private fetcher: typeof fetch = fetch, private options: Options = {}) {
    this.maxRunMs = options.maxRunMs ?? 60000; this.renewEveryMs = options.renewEveryMs ?? 15000;
    if (!Number.isSafeInteger(this.maxRunMs) || this.maxRunMs < 1 || this.maxRunMs > 60000 ||
        !Number.isSafeInteger(this.renewEveryMs) || this.renewEveryMs < 1 || this.renewEveryMs > 15000) throw new RangeError("Неверные сроки передачи оплаты");
  }

  async run(job: Job): Promise<boolean> {
    if (job.kind !== "customer_projection" && job.kind !== "customer_projection_setup") throw new DomainError("Неверный вид фоновой задачи.", 400);
    if (!this.config) { await failJob(this.pool, job); return false; }
    const service = new CustomerProjections(this.pool, this.config.encryptionKey), controller = new AbortController();
    const signal = this.options.signal ? AbortSignal.any([controller.signal, this.options.signal]) : controller.signal;
    const deadline = setTimeout(() => controller.abort(new Error("Payment transfer time limit exceeded")), this.maxRunMs);
    let pulse: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (pulse || signal.aborted) return;
      pulse = renewJob(this.pool, job).then(renewed => { if (!renewed) throw Error("Payment job lease lost"); })
        .catch(error => { controller.abort(error); }).finally(() => { pulse = undefined; });
    }, this.renewEveryMs);
    const fetcher: typeof fetch = async (url, init) => {
      signal.throwIfAborted();
      // Check the live lease before every new request. An in-flight response is still recorded below.
      if (!await renewJob(this.pool, job)) throw Error("Payment job lease lost");
      signal.throwIfAborted();
      return this.fetcher(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
    };
    try {
      signal.throwIfAborted();
      if (job.kind === "customer_projection_setup") return await this.prepare(job, service, fetcher, signal);
      const source = await service.preflight(job);
      if (source.kind === "done") return source.jobFinished || await finishJob(this.pool, job);
      const client = new MetrikaClient({ token: source.token, fetcher }), management = new MetrikaManagement({ token: source.token, fetcher });
      const counter = await client.counter(source.counterId);
      if (eligibleCounters([counter], source.website).length !== 1 || counter.time_zone_name !== source.timeZone) throw new DomainError("Счётчик оплаты требует сверки.", 409);
      await management.verifyActionGoal(source.goalId, { counterId: source.counterId, eventName: source.eventName, name: "Первый оплаченный новый клиент — Штурман" });
      signal.throwIfAborted();
      const grant = await service.authorize(job);
      if (grant.kind === "done" || grant.kind === "canceled") return ("jobFinished" in grant && grant.jobFinished) || await finishJob(this.pool, job);
      const offline = new MetrikaOffline(grant.token, fetcher);
      if (grant.kind === "send") {
        const startedAt = Date.now();
        try {
          if (grant.token !== source.token || grant.counterId !== source.counterId || grant.input.target !== source.eventName) throw Error("Payment preflight changed");
          signal.throwIfAborted();
          const result = await offline.upload(grant.counterId, grant.comment, grant.input);
          if (!this.matches(result, grant, startedAt)) throw Error("Payment response not proven");
          await service.observe(grant.owner, grant.business, grant.attemptId, { kind: "uploaded", uploadId: result.id, source: "post" });
          return await finishJob(this.pool, job);
        } catch (error) {
          await service.observe(grant.owner, grant.business, grant.attemptId, { kind: error instanceof MetrikaMutationRejected ? "rejected" : "unknown", source: "post" });
          await this.retry(job, error); return false;
        }
      }
      let result: Upload | null;
      try { result = await this.reconcile(offline, grant, signal); }
      catch (error) {
        await service.observe(grant.owner, grant.business, grant.attemptId, { kind: "unknown", source: "journal" });
        await this.retry(job, error); return false;
      }
      await service.observe(grant.owner, grant.business, grant.attemptId, result ? { kind: "uploaded", uploadId: result.id, source: "journal" } : { kind: "unknown", source: "journal" });
      if (result) return await finishJob(this.pool, job);
      await failJob(this.pool, job); return false;
    } catch (error) { await this.retry(job, error); return false; }
    finally { clearTimeout(deadline); clearInterval(timer); await pulse; }
  }

  private async prepare(job: Job, service: CustomerProjections, fetcher: typeof fetch, signal: AbortSignal) {
    const current = await service.prepareForJob(job);
    if (current.state !== "not_eligible" || current.reason !== "goal_not_ready") return await finishJob(this.pool, job);
    if (!this.config) throw new DomainError("Подключение Метрики не настроено.", 503);
    const payload = job.payload as { businessId: string; personId: string };
    const source = (await this.pool.query<{ id: string }>("SELECT id FROM metrika_connections WHERE owner_id=$1 AND business_id=$2 AND status='connected' AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp())", [job.owner_id, payload.businessId])).rows[0];
    if (!source) throw new DomainError("Подключение Метрики изменилось.", 409);
    const previous = (await new AnalyticsOperations(this.pool, this.config).list(job.owner_id, payload.businessId))
      .find(operation => operation.kind === "paid_goal" && operation.sourceId === source.id);
    signal.throwIfAborted();
    const result = await new AnalyticsSetup(this.pool, this.config, fetcher).run(job.owner_id, payload.businessId, { id: previous?.id ?? randomUUID(), sourceId: source.id, kind: "paid_goal" });
    signal.throwIfAborted();
    if (result.state === "verified") {
      await service.prepareForJob(job);
      return await finishJob(this.pool, job);
    }
    if (["rejected", "conflict", "stale"].includes(result.state)) return await finishJob(this.pool, job);
    await this.retry(job); return false;
  }

  private async retry(job: Job, error?: unknown) {
    const quota = (error instanceof MetrikaError || error instanceof MetrikaMutationRejected) && error.code === "quota";
    const delay = quota ? Math.min(3600, Math.max(60, error.retryAfterSeconds ?? 60)) : 0;
    await transaction(this.pool, async client => {
      if (!await failJob(client, job) || !delay) return;
      await client.query("UPDATE jobs SET run_after=GREATEST(run_after,clock_timestamp()+make_interval(secs=>$2)) WHERE id=$1 AND state='pending'", [job.id, delay]);
    });
  }

  private matches(row: Upload, grant: Grant, permittedAt: number) {
    const created = Date.parse(row.create_time);
    return row.comment === grant.comment && row.type === "BASIC" && row.client_id_type === (grant.input.identifier.type === "ClientId" ? "CLIENT_ID" : "YCLID") &&
      row.source_quantity === 1 && row.line_quantity === 1 && created >= permittedAt - 60000 && created <= permittedAt + 120000;
  }

  private async reconcile(offline: MetrikaOffline, grant: Extract<Grant, { kind: "reconcile" }>, signal: AbortSignal) {
    const seen = new Set<string>(), candidates: Upload[] = [];
    let offset = 0;
    for (let page = 0; page < 20; page++) {
      signal.throwIfAborted();
      const result = await offline.page(grant.counterId, { offset, limit: 100 });
      for (const row of result.uploadings) {
        if (seen.has(row.id)) return null;
        seen.add(row.id); if (row.comment === grant.comment) candidates.push(row);
      }
      if (result.nextOffset === null) return candidates.length === 1 && this.matches(candidates[0]!, grant, Date.parse(grant.permittedAt)) ? candidates[0]! : null;
      offset = result.nextOffset;
    }
    return null;
  }
}
