import { eligibleCounters } from "../connections/metrika";
import type { Pool } from "pg";
import type { MetrikaConfiguration } from "../connections/metrika";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { failJob, finishJob, renewJob, requireJobLease, type Job } from "../jobs/store";
import { MetrikaClient, MetrikaError } from "../integrations/metrika";
import { MetrikaLogs } from "../integrations/metrika-logs";
import { MetrikaMutationRejected } from "../integrations/metrika-management";
import { MetrikaLogSnapshots } from "./metrika-log-snapshots";

type Options = { signal?: AbortSignal; maxRunMs?: number; renewEveryMs?: number };
export class MetrikaLogSnapshotWorker {
  private maxRunMs: number;
  private renewEveryMs: number;
  constructor(private pool: Pool, private config: MetrikaConfiguration | null, private fetcher: typeof fetch = fetch, private options: Options = {}) {
    this.maxRunMs = options.maxRunMs ?? 60000; this.renewEveryMs = options.renewEveryMs ?? 15000;
    if (!Number.isSafeInteger(this.maxRunMs) || this.maxRunMs < 1 || this.maxRunMs > 60000 || !Number.isSafeInteger(this.renewEveryMs) || this.renewEveryMs < 1 || this.renewEveryMs > 15000) throw new RangeError("Неверные сроки проверки выгрузки");
  }
  private async waitForProcessing(job: Job) {
    await transaction(this.pool, async db => {
      await requireJobLease(db, job);
      await db.query("UPDATE jobs SET state='pending',attempts=0,run_after=clock_timestamp()+interval '30 seconds',lease_token=NULL,lease_until=NULL,finished_at=NULL,last_error=NULL WHERE id=$1 AND owner_id=$2 AND kind=$3 AND state='running' AND lease_token=$4 AND lease_until>clock_timestamp()", [job.id, job.owner_id, job.kind, job.lease_token]);
    });
  }

  private async retry(job: Job, error?: unknown) {
    const quota = (error instanceof MetrikaError || error instanceof MetrikaMutationRejected) && error.code === "quota";
    const delay = quota ? Math.min(3600, Math.max(60, error.retryAfterSeconds ?? 60)) : 0;
    await transaction(this.pool, async db => {
      if (!await failJob(db, job) || !delay) return;
      await db.query("UPDATE jobs SET run_after=GREATEST(run_after,clock_timestamp()+make_interval(secs=>$2)) WHERE id=$1 AND state='pending'", [job.id, delay]);
    });
  }
  async run(job: Job): Promise<boolean> {
    if (job.kind !== "metrika_log_snapshot") throw new DomainError("Неверный вид фоновой задачи.", 400);
    if (!this.config) { await failJob(this.pool, job); return false; }
    const service = new MetrikaLogSnapshots(this.pool, this.config.encryptionKey), controller = new AbortController();
    const signal = this.options.signal ? AbortSignal.any([controller.signal, this.options.signal]) : controller.signal;
    const deadline = setTimeout(() => controller.abort(new Error("Log snapshot time limit exceeded")), this.maxRunMs);
    let pulse: Promise<void> | undefined, createAttempt: string | undefined, cleanAttempt: string | undefined;
    const timer = setInterval(() => {
      if (pulse || signal.aborted) return;
      pulse = renewJob(this.pool, job).then(ok => { if (!ok) throw Error("Log job lease lost"); }).catch(error => { controller.abort(error); }).finally(() => { pulse = undefined; });
    }, this.renewEveryMs);
    const fetcher: typeof fetch = async (input, init) => {
      signal.throwIfAborted(); if (!await renewJob(this.pool, job)) throw Error("Log job lease lost");
      const current = await service.preflight(job); if (current.kind === "stop") throw new DomainError("Выгрузка больше не разрешена.", 409);
      signal.throwIfAborted();
      const url = new URL(input instanceof Request ? input.url : String(input)), method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (url.origin !== "https://api-metrika.yandex.net") throw new DomainError("Недопустимый адрес выгрузки.", 409);
      if (method === "POST") {
        if (url.pathname === `/management/v1/counter/${current.counterId}/logrequests`) createAttempt = (await service.allowCreate(job)).id;
        else if (current.requestId && url.pathname === `/management/v1/counter/${current.counterId}/logrequest/${current.requestId}/clean`) cleanAttempt = (await service.allowClean(job)).id;
        else throw new DomainError("Недопустимое изменение выгрузки.", 409);
      }
      signal.throwIfAborted();
      return this.fetcher(input, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
    };
    try {
      signal.throwIfAborted(); let grant = await service.preflight(job);
      if (grant.kind === "stop") return await finishJob(this.pool, job);
      const counter = await new MetrikaClient({ token: grant.token, fetcher }).counter(grant.counterId);
      if (eligibleCounters([counter], grant.website).length !== 1 || counter.time_zone_name !== grant.plan.timeZone) throw new DomainError("Счётчик выгрузки требует повторной проверки.", 409);
      const client = new MetrikaLogs(grant.token, fetcher);
      if (grant.kind === "create") {
        try {
          const created = await client.create(grant.counterId, grant.plan);
          if (!createAttempt) throw Error("Missing persistent creation permission");
          await service.observeCreate(job.owner_id, (job.payload as { businessId: string }).businessId, createAttempt, created);
        } catch (error) {
          if (createAttempt) await service.observeCreate(job.owner_id, (job.payload as { businessId: string }).businessId, createAttempt, null);
          await this.retry(job, error); return false;
        }
        grant = await service.preflight(job); if (grant.kind === "stop") return await finishJob(this.pool, job);
      }
      if (!grant.requestId) return await finishJob(this.pool, job);
      const known = { ...grant.plan, counterId: grant.counterId, requestId: grant.requestId };
      signal.throwIfAborted(); let record = await client.get(known), status = await service.acceptManifest(job, record);
      if (status.cleanupState === "cleaned" || ["stale", "conflict", "rejected"].includes(status.state)) return await finishJob(this.pool, job);
      if (record.status !== "processed") { await this.waitForProcessing(job); return false; }
      if (status.state !== "complete") {
        const stored = new Set(grant.storedParts.map(part => part.partNumber));
        for (const part of record.parts) {
          signal.throwIfAborted(); if (stored.has(part.partNumber)) continue;
          await service.savePart(job, await client.download(known, part.partNumber));
        }
        // A processed manifest must still match after the last downloaded part.
        signal.throwIfAborted(); record = await client.get(known); status = await service.acceptManifest(job, record);
        if (status.state !== "reading" || record.status !== "processed") {
          if (["stale", "conflict", "rejected"].includes(status.state)) return await finishJob(this.pool, job);
          await this.waitForProcessing(job); return false;
        }
        await service.publish(job);
      }
      signal.throwIfAborted(); const complete = await service.preflight(job);
      if (complete.kind === "stop") return await finishJob(this.pool, job);
      try {
        const cleaned = await client.clean(known, complete.storedParts);
        if (!cleanAttempt) throw Error("Missing persistent cleanup permission");
        await service.observeClean(job.owner_id, (job.payload as { businessId: string }).businessId, cleanAttempt, cleaned);
      } catch (error) {
        if (cleanAttempt) await service.observeClean(job.owner_id, (job.payload as { businessId: string }).businessId, cleanAttempt, null);
        await this.retry(job, error); return false;
      }
      return await finishJob(this.pool, job);
    } catch (error) { await this.retry(job, error); return false; }
    finally { clearTimeout(deadline); clearInterval(timer); await pulse; }
  }
}
