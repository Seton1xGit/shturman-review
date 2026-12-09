import type { Pool } from "pg";
import type { DirectConfiguration } from "../connections/direct";
import type { Job } from "../jobs/store";
import { CampaignSafetyExecution } from "./safety-stop-execution";
import { driveProtectiveStop } from "./protective-stop-driver";

export class CampaignSafetyWorker {
  private readonly store: CampaignSafetyExecution;
  constructor(private readonly pool: Pool, private readonly config: DirectConfiguration | null, private readonly fetcher: typeof fetch = fetch, private readonly options: { signal?: AbortSignal } = {}) { this.store = new CampaignSafetyExecution(pool); }
  async run(job: Job): Promise<boolean> { return driveProtectiveStop(this.pool, this.store, this.config, this.fetcher, this.options, job); }
}
