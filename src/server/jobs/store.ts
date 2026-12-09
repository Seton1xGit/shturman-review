import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { DomainError } from "../errors";
import { transaction } from "../db";
import { recordEvent } from "../businesses/store";
import { z } from "zod";

export type Job = { id: string; owner_id: string; kind: "budget_review" | "campaign_prepare" | "customer_projection" | "customer_projection_setup" | "metrika_log_snapshot" | "customer_attribution" | "customer_attribution_evidence" | "customer_attribution_source"; payload: unknown; lease_token: string; attempts: number };
const reviewPayload = z.object({ planId: z.uuid() });

export async function claimJob(pool: Pool): Promise<Job | null> {
  return transaction(pool, async client => {
    await client.query("UPDATE jobs SET state='failed',lease_token=NULL,lease_until=NULL,finished_at=now(),last_error='Исчерпаны попытки после остановки процесса' WHERE state='running' AND lease_until<clock_timestamp() AND attempts>=max_attempts");
    const result = await client.query<Job>(`UPDATE jobs SET state='running', attempts=attempts+1, lease_token=$1, lease_until=clock_timestamp()+interval '60 seconds'
      WHERE id=(SELECT id FROM jobs WHERE attempts<max_attempts AND ((state='pending' AND run_after<=now()) OR (state='running' AND lease_until<clock_timestamp())) ORDER BY CASE WHEN kind='budget_review' AND payload->>'action' IN ('safety_stop','protective_stop') THEN 0 ELSE 1 END,run_after,created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING id,owner_id,kind,payload,lease_token,attempts`, [randomUUID()]);
    return result.rows[0] ?? null;
  });
}

export async function finishBudgetReview(pool: Pool, job: Job): Promise<boolean> {
  if (job.kind !== "budget_review") throw new DomainError("Неверный вид фоновой задачи.", 400);
  const payload = reviewPayload.parse(job.payload);
  return transaction(pool, async client => {
    if (!await lockedJobLease(client, job)) return false;
    const plan = await client.query<{ business_id: string; limit_kopecks: string; reserved_kopecks: string; settled_kopecks: string }>("SELECT business_id,limit_kopecks,reserved_kopecks,settled_kopecks FROM budget_plans WHERE id=$1 AND owner_id=$2", [payload.planId, job.owner_id]);
    const row = plan.rows[0];
    if (!row) throw new Error("Бюджет задания не найден");
    if (BigInt(row.reserved_kopecks) + BigInt(row.settled_kopecks) > BigInt(row.limit_kopecks)) throw new Error("Нарушено ограничение бюджета");
    if (!await finishJob(client, job)) return false;
    await recordEvent(client, job.owner_id, row.business_id, `job:${job.id}`, "budget_reviewed", "Проверили сохранённый бюджет: внутренний резерв укладывается в предел. Реальные расходы Директа ещё не сверялись.", { planId: payload.planId });
    return true;
  });
}

export async function failJob(database: Pool | PoolClient, job: Job): Promise<boolean> {
  return jobTransaction(database, async client => {
    if (!await lockedJobLease(client, job)) return false;
    const result = await client.query(`UPDATE jobs SET state=CASE WHEN attempts>=max_attempts THEN 'failed' ELSE 'pending' END,
      finished_at=CASE WHEN attempts>=max_attempts THEN now() ELSE NULL END,
      run_after=now()+make_interval(secs=>LEAST(900,POWER(2,attempts)::integer)),
      lease_token=NULL,lease_until=NULL,last_error='Не удалось выполнить проверку; повтор назначен автоматически'
      WHERE id=$1 AND owner_id=$2 AND kind=$3 AND state='running' AND lease_token=$4 AND lease_until>clock_timestamp()`,
      [job.id, job.owner_id, job.kind, job.lease_token]);
    return result.rowCount === 1;
  });
}

/** Locks the exact live attempt inside the caller's transaction. Lock domain sources first. */
export async function requireJobLease(client: PoolClient, job: Job): Promise<void> {
  if (!await lockedJobLease(client, job)) throw new DomainError("Право обработки задачи истекло или заменено. Повторите проверку.", 409);
}

/** A separate statement is essential: a WHERE evaluated before a lock wait can be stale. */
async function lockedJobLease(client: PoolClient, job: Job): Promise<boolean> {
  const identity = [job.id, job.owner_id, job.kind];
  if (!(await client.query("SELECT id FROM jobs WHERE id=$1 AND owner_id=$2 AND kind=$3 FOR UPDATE", identity)).rowCount) return false;
  const live = await client.query(`SELECT id FROM jobs WHERE id=$1 AND owner_id=$2 AND kind=$3
    AND state='running' AND lease_token=$4 AND lease_until>clock_timestamp()`, [...identity, job.lease_token]);
  return live.rowCount === 1;
}

function jobTransaction<T>(database: Pool | PoolClient, action: (client: PoolClient) => Promise<T>): Promise<T> {
  return "release" in database ? action(database) : transaction(database, action);
}

/** Extends an existing live attempt; never revives an expired or replaced one. */
export async function renewJob(database: Pool | PoolClient, job: Job): Promise<boolean> {
  return jobTransaction(database, async client => {
    if (!await lockedJobLease(client, job)) return false;
    const result = await client.query(`UPDATE jobs SET lease_until=clock_timestamp()+interval '60 seconds'
      WHERE id=$1 AND owner_id=$2 AND kind=$3 AND state='running' AND lease_token=$4 AND lease_until>clock_timestamp()`,
      [job.id, job.owner_id, job.kind, job.lease_token]);
    return result.rowCount === 1;
  });
}

/** May share a transaction with domain completion; stale handlers cannot finish new attempts. */
export async function finishJob(database: Pool | PoolClient, job: Job): Promise<boolean> {
  return jobTransaction(database, async client => {
    if (!await lockedJobLease(client, job)) return false;
    const result = await client.query(`UPDATE jobs SET state='succeeded',lease_token=NULL,lease_until=NULL,finished_at=now(),last_error=NULL
      WHERE id=$1 AND owner_id=$2 AND kind=$3 AND state='running' AND lease_token=$4 AND lease_until>clock_timestamp()`,
      [job.id, job.owner_id, job.kind, job.lease_token]);
    return result.rowCount === 1;
  });
}
