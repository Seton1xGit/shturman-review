import { createHmac, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { vi } from "vitest";
import { transaction } from "../../src/server/db";
import { CustomerAttribution } from "../../src/server/analytics/customer-attribution";
import { CustomerAttributionDays } from "../../src/server/analytics/customer-attribution-days";
import { MetrikaLogSnapshots } from "../../src/server/analytics/metrika-log-snapshots";
import { finishJob, type Job } from "../../src/server/jobs/store";
import { projectionStatusFixture } from "./projection-status-fixture";

/** Artificial historical facts, inserted once. Never alter clocks/guards in PostgreSQL. */
export async function attributionHistoryFixture(pool: Pool, owners: string[], key: string) {
  const past = Math.floor((Date.now() - 7 * 86400000) / 1000) * 1000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(past);
  let original: Awaited<ReturnType<typeof projectionStatusFixture>>;
  try { original = await projectionStatusFixture(pool, owners, key); } finally { clock.mockRestore(); }
  const f = original!, { prepared, job } = await f.prepare(), attemptId = randomUUID(), changeId = randomUUID();
  await transaction(pool, async db => {
    const row = (await db.query("SELECT revision,current_input_id FROM customer_projections WHERE id=$1 FOR UPDATE", [prepared.id])).rows[0];
    const saved = (await db.query("SELECT input_hash FROM customer_projection_inputs WHERE id=$1", [row.current_input_id])).rows[0];
    await db.query("INSERT INTO customer_projection_attempts(id,projection_id,input_id,owner_id,business_id,attempt_no,job_id,lease_token,request_hash,permitted_at) VALUES($1,$2,$3,$4,$5,1,$6,$7,$8,$9)", [attemptId, prepared.id, row.current_input_id, f.owner, f.business, job.id, job.lease_token, saved.input_hash, new Date(past)]);
    await db.query("INSERT INTO customer_projection_changes(id,projection_id,owner_id,business_id,revision,before_state,before_input_id,after_state,after_input_id,reason) VALUES($1,$2,$3,$4,$5,'prepared',$6,'sending',$6,'sending')", [changeId, prepared.id, f.owner, f.business, row.revision + 1, row.current_input_id]);
    await db.query("UPDATE customer_projections SET state='sending',revision=revision+1,latest_change_id=$2,authorized_once=true,latest_attempt_id=$3 WHERE id=$1", [prepared.id, changeId, attemptId]);
  });
  await f.service.observe(f.owner, f.business, attemptId, { kind: "uploaded", uploadId: "9007199254740993", source: "post" });
  const checks = new CustomerAttribution(pool, key), check = await checks.prepare(f.owner, f.business, prepared.id);
  const active = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [check.jobId, randomUUID()])).rows[0]!;
  const permit = await checks.allowRead(active);
  const comment = (await pool.query("SELECT comment FROM customer_projection_inputs WHERE projection_id=$1", [prepared.id])).rows[0].comment as string;
  const response = { id: "9007199254740993", create_time: new Date(past).toISOString(), source_quantity: 1, line_quantity: 1, comment, type: "BASIC", client_id_type: "CLIENT_ID", status: "PROCESSED" };
  const receiptHash = createHmac("sha256", Buffer.from(key, "base64")).update("customer-attribution:v1:").update(JSON.stringify([permit.id, "verified", response])).digest("hex");
  await pool.query("INSERT INTO customer_attribution_receipts(id,check_id,owner_id,business_id,read_id,kind,response,response_hash,observed_at) VALUES($1,$2,$3,$4,$5,'verified',$6,$7,$8)", [randomUUID(), check.id, f.owner, f.business, permit.id, JSON.stringify(response), receiptHash, new Date(past + 3600000)]);
  await checks.preflight(active);
  const logs = new MetrikaLogSnapshots(pool, key), queue = new CustomerAttributionDays(pool, key);
  return { ...f, check, checks, logs, queue, prepared, past };
}

/** Exercise real storage/publication/cleanup with an artificial empty provider manifest. */
export async function completeHistoricalEmpty(pool: Pool, f: Awaited<ReturnType<typeof attributionHistoryFixture>>, exportId: string) {
  const row = (await pool.query("SELECT e.job_id,e.day::text,e.source FROM metrika_log_exports e WHERE e.id=$1 AND e.owner_id=$2 AND e.business_id=$3", [exportId, f.owner, f.business])).rows[0];
  if (!row) throw Error("Own historical fixture export required");
  const job = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [row.job_id, randomUUID()])).rows[0]!;
  const record = { counterId: 81, requestId: (BigInt("0x" + randomUUID().replaceAll("-", "")) % 1000000000000000000n + 1n).toString(), day: row.day as string, timeZone: "Europe/Moscow", source: row.source as "hits" | "visits", status: "processed" as const, size: 0, parts: [] };
  const attempt = await f.logs.allowCreate(job);
  await f.logs.observeCreate(f.owner, f.business, attempt.id, record);
  await f.logs.acceptManifest(job, record); await f.logs.publish(job);
  const cleaning = await f.logs.allowClean(job);
  await f.logs.observeClean(f.owner, f.business, cleaning.id, { ...record, status: "cleaned_by_user" });
  if (!await finishJob(pool, job)) throw Error("Historical fixture job lease lost");
}
