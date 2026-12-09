import type { Pool } from "pg";
import type { DirectConfiguration } from "../connections/direct";
import type { Job } from "../jobs/store";
import { BudgetHaltExecution } from "./budget-halt-execution";
import { driveProtectiveStop } from "./protective-stop-driver";

/** A bounded turn; a restart always starts with a new provider read. */
export class BudgetHaltWorker {
  private readonly store: BudgetHaltExecution;
  constructor(pool: Pool, private readonly config: DirectConfiguration | null, private readonly fetcher: typeof fetch = fetch, private readonly options: { signal?: AbortSignal } = {}) { this.pool = pool; this.store = new BudgetHaltExecution(pool); }
  private readonly pool: Pool;
  async run(job: Job): Promise<boolean> { return driveProtectiveStop(this.pool, this.store, this.config, this.fetcher, this.options, job); }
}
