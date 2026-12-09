import type { Pool } from "pg";
import { CustomerAttributionEvidence } from "./customer-attribution-evidence";
import { failJob, renewJob, type Job } from "../jobs/store";

export class CustomerAttributionEvidenceWorker {
  constructor(private pool: Pool, private key: string | null, private signal?: AbortSignal) {}
  async run(job: Job) {
    try {
      this.signal?.throwIfAborted();
      if (!this.key) { await failJob(this.pool, job); return false; }
      if (!await renewJob(this.pool, job)) return false;
      return await new CustomerAttributionEvidence(this.pool, this.key).step(job, this.signal);
    } catch { await failJob(this.pool, job); return false; }
  }
}
