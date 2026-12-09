import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import { finishJob, renewJob, requireJobLease, type Job } from "../jobs/store";
import { safetyExplanation, type SafetyRecord } from "./safety-stops";
import type { StopOperation, StopReceipt } from "./budget-halt-execution";

export const safetyStopPayload = z.strictObject({ action: z.literal("safety_stop"), stopId: z.uuid() });
export type SafetyPermit = { id: string; owner_id: string; business_id: string; stop_id: string; job_id: string; lease_token: string;
  campaign_id: string; operation: StopOperation; connection_id: string; connection_version: string; expires_at: Date };

export class CampaignSafetyExecution {
  constructor(private readonly pool: Pool) {}
  private async context(db: PoolClient, job: Job) {
    if (job.kind !== "budget_review") throw new DomainError("Неверная задача защитной остановки.");
    const payload = safetyStopPayload.parse(job.payload);
    await db.query('SELECT id FROM "user" WHERE id=$1 FOR KEY SHARE', [job.owner_id]);
    const row = (await db.query<SafetyRecord>("SELECT * FROM campaign_safety_stops WHERE id=$1 AND owner_id=$2", [payload.stopId, job.owner_id])).rows[0];
    if (!row) throw new DomainError("Собственное требование остановки не найдено.", 404);
    await db.query("SELECT id FROM budget_plans WHERE id=$1 AND owner_id=$2 FOR UPDATE", [row.plan_id, job.owner_id]);
    await requireJobLease(db, job);
    if (!(await db.query<{ own: boolean }>("SELECT campaign_safety_owns_campaign($1) own", [row.id])).rows[0]!.own) return null;
    const source = (await db.query<{ connectionId: string; connectionVersion: string; clientId: string; currency: string }>(`SELECT id "connectionId",publication_version "connectionVersion",client_id "clientId",currency
      FROM direct_connections WHERE owner_id=$1 AND client_id=$2 AND currency='RUB' AND status='connected' AND tokens_envelope IS NOT NULL
        AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp()) ORDER BY verified_at DESC,id LIMIT 1 FOR SHARE`, [job.owner_id, row.client_id])).rows[0];
    return source ? { row, source } : null;
  }

  async next(job: Job) {
    return transaction(this.pool, async db => {
      const current = await this.context(db, job);
      if (!current) return { kind: "blocked" as const };
      const confirmed = await db.query("SELECT c.permit_id FROM campaign_safety_confirmations c JOIN campaign_safety_permits q ON q.id=c.permit_id WHERE c.stop_id=$1 AND q.job_id=$2 AND q.lease_token=$3 AND c.created_at>clock_timestamp()-interval '60 seconds'", [current.row.id, job.id, job.lease_token]);
      return confirmed.rowCount ? { kind: "complete" as const } : { kind: "campaign" as const, campaignId: current.row.campaign_id, source: current.source };
    });
  }

  async permit(job: Job, campaign: string, operation: StopOperation, accountRead?: string, previousRead?: string): Promise<SafetyPermit> {
    return transaction(this.pool, async db => {
      const current = await this.context(db, job);
      if (!current || current.row.campaign_id !== campaign) throw new DomainError("Нет текущего доступа к собственной кампании для остановки.", 409);
      if (!await renewJob(db, job)) throw new DomainError("Право задачи потеряно.", 409);
      const q = (await db.query<SafetyPermit>(`INSERT INTO campaign_safety_permits(id,owner_id,business_id,stop_id,job_id,lease_token,campaign_id,operation,connection_id,connection_version,account_read,previous_read)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [randomUUID(), job.owner_id, current.row.business_id, current.row.id, job.id, job.lease_token, campaign, operation,
        current.source.connectionId, current.source.connectionVersion, accountRead ?? null, previousRead ?? null])).rows[0]!;
      if (operation === "suspend") await recordEvent(db, job.owner_id, q.business_id, `safety-request:${q.id}`, "campaign_safety_stop_prepared",
        `${safetyExplanation[current.row.reason]} Подготовлена остановка своей кампании; команда ещё не подтверждена.`, { stopId: q.stop_id, campaignId: q.campaign_id, permitId: q.id });
      return q;
    });
  }

  async transmit(job: Job, permit: SafetyPermit): Promise<boolean> {
    return transaction(this.pool, async db => {
      const current = await this.context(db, job); if (!current || current.row.id !== permit.stop_id) return false;
      const q = (await db.query<SafetyPermit>("SELECT * FROM campaign_safety_permits WHERE id=$1 AND owner_id=$2 AND job_id=$3 AND lease_token=$4 AND expires_at>clock_timestamp()", [permit.id, job.owner_id, job.id, job.lease_token])).rows[0];
      if (!q || q.connection_id !== current.source.connectionId || q.connection_version !== current.source.connectionVersion) return false;
      if ((await db.query("SELECT permit_id FROM campaign_safety_receipts WHERE permit_id=$1", [q.id])).rowCount) return false;
      return (await db.query("INSERT INTO campaign_safety_transmissions(permit_id,owner_id,business_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [q.id, q.owner_id, q.business_id])).rowCount === 1;
    });
  }

  async receipt(permit: SafetyPermit, result: StopReceipt) {
    await transaction(this.pool, async db => {
      const state = result.kind === "observed" ? result.state : null;
      const old = (await db.query<{ kind: string; state: string | null }>("SELECT kind,state FROM campaign_safety_receipts WHERE permit_id=$1", [permit.id])).rows[0];
      if (old) { if (old.kind !== result.kind || old.state !== state) throw new DomainError("Сохранённый ответ нельзя заменить.", 409); return; }
      await db.query("INSERT INTO campaign_safety_receipts(permit_id,owner_id,business_id,kind,state) VALUES($1,$2,$3,$4,$5)", [permit.id, permit.owner_id, permit.business_id, result.kind, state]);
      if (permit.operation === "suspend") await recordEvent(db, permit.owner_id, permit.business_id, `safety-response:${permit.id}`, "campaign_safety_stop_response",
        result.kind === "applied" ? "Директ принял защитную остановку; состояние ещё проверяем." : result.kind === "rejected" ? "Директ отклонил защитную остановку; проверка будет повторена." : "Ответ на защитную остановку неизвестен. Сначала прочитаем состояние, повторная запись вслепую запрещена.",
        { stopId: permit.stop_id, campaignId: permit.campaign_id, permitId: permit.id, result: result.kind });
    });
  }

  async confirm(job: Job, permit: SafetyPermit, state: "SUSPENDED" | "ENDED" | "ARCHIVED"): Promise<boolean> {
    return transaction(this.pool, async db => {
      const current = await this.context(db, job);
      if (!current || current.row.id !== permit.stop_id || permit.job_id !== job.id || permit.lease_token !== job.lease_token) return false;
      if ((await db.query("SELECT permit_id FROM campaign_safety_confirmations WHERE permit_id=$1", [permit.id])).rowCount) return true;
      await db.query("INSERT INTO campaign_safety_confirmations(permit_id,owner_id,business_id,stop_id,campaign_id,state) VALUES($1,$2,$3,$4,$5,$6)",
        [permit.id, permit.owner_id, permit.business_id, permit.stop_id, permit.campaign_id, state]);
      await recordEvent(db, permit.owner_id, permit.business_id, `safety-confirmed:${permit.stop_id}:${state}`, "campaign_safety_stop_confirmed",
        state === "SUSPENDED" ? "Повторное чтение Директа подтвердило защитную остановку. Денежный резерв сохранён." : "Директ подтвердил: кампания закончилась или архивирована, показы не идут. Денежный резерв сохранён.",
        { stopId: permit.stop_id, campaignId: permit.campaign_id, state });
      return true;
    });
  }

  async complete(job: Job): Promise<boolean> {
    return transaction(this.pool, async db => {
      const current = await this.context(db, job); if (!current) return false;
      if (!(await db.query("SELECT c.permit_id FROM campaign_safety_confirmations c JOIN campaign_safety_permits q ON q.id=c.permit_id WHERE c.stop_id=$1 AND q.job_id=$2 AND q.lease_token=$3 AND c.created_at>clock_timestamp()-interval '60 seconds'", [current.row.id, job.id, job.lease_token])).rowCount) return false;
      return finishJob(db, job);
    });
  }

  async defer(job: Job, seconds = 60): Promise<boolean> {
    if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 3600) throw new RangeError("Неверный срок повторной проверки");
    return transaction(this.pool, async db => {
      await requireJobLease(db, job);
      return (await db.query("UPDATE jobs SET state='pending',attempts=0,run_after=clock_timestamp()+make_interval(secs=>$2),lease_token=NULL,lease_until=NULL,finished_at=NULL,last_error='Защитная остановка ещё не подтверждена; проверяем доступ и состояние.' WHERE id=$1", [job.id, seconds])).rowCount === 1;
    });
  }
}
