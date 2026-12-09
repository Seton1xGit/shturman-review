import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import { finishJob, renewJob, requireJobLease, type Job } from "../jobs/store";
import { BudgetHaltRecords } from "./budget-halts";

export const protectiveStopPayload=z.strictObject({action:z.literal("protective_stop"),planId:z.uuid(),haltId:z.uuid()});
export type StopOperation="account"|"get"|"suspend";
export type StopReceipt={kind:"account_verified"|"applied"|"rejected"|"unknown"}|{kind:"observed";state:"OFF"|"ON"|"SUSPENDED"|"ENDED"|"ARCHIVED"};
export type StopPermit={id:string;halt_id:string;owner_id:string;business_id:string;job_id:string;lease_token:string;campaign_id:string;operation:StopOperation;cycle_id:string;expires_at:Date};
type Context={record:Awaited<ReturnType<BudgetHaltRecords["read"]>>["record"];cycleId:string;source:{connectionId:string;connectionVersion:string;clientId:string;currency:string}};

/** Durable permission/facts; no provider calls and no changes to money. */
export class BudgetHaltExecution {
  private readonly records:BudgetHaltRecords;
  constructor(private readonly pool:Pool){this.records=new BudgetHaltRecords(pool);}

  private async context(db:PoolClient,job:Job):Promise<Context|null>{
    if(job.kind!=="budget_review")throw new DomainError("Неверная задача защитной остановки.");
    const payload=protectiveStopPayload.parse(job.payload);
    const current=await this.records.readInTransaction(db,job.owner_id,payload.haltId);
    await requireJobLease(db,job);
    if(current.record.planId!==payload.planId)throw new DomainError("Бюджет задачи не совпадает.",409);
    if(!current.record.applicable||!current.currentCycleId)return null;
    const h=(await db.query<{connection_id:string;connection_version:string;client_id:string}>("SELECT connection_id,connection_version,client_id FROM budget_halt_records WHERE id=$1 AND owner_id=$2",[payload.haltId,job.owner_id])).rows[0]!;
    return{record:current.record,cycleId:current.currentCycleId,source:{connectionId:h.connection_id,connectionVersion:h.connection_version,clientId:h.client_id,currency:"RUB"}};
  }

  async next(job:Job){
    return transaction(this.pool,async db=>{
      const current=await this.context(db,job);if(!current)return{kind:"blocked" as const};
      const row=(await db.query<{id:string}>(`SELECT value id FROM budget_halt_records h,jsonb_array_elements_text(h.campaign_ids)
        WHERE h.id=$1 AND NOT EXISTS(SELECT 1 FROM budget_halt_confirmations c WHERE c.halt_id=h.id AND c.owner_id=h.owner_id AND c.campaign_id=value::bigint)
        ORDER BY value::bigint LIMIT 1`,[current.record.id])).rows[0];
      return row?{kind:"campaign" as const,campaignId:row.id,source:current.source}:{kind:"complete" as const};
    });
  }

  async permit(job:Job,campaignId:string,operation:StopOperation,accountRead?:string,previousRead?:string):Promise<StopPermit>{
    return transaction(this.pool,async db=>{
      const current=await this.context(db,job);
      if(!current||!current.record.campaignIds.includes(campaignId))throw new DomainError("Основание остановки изменилось.",409);
      if(!await renewJob(db,job))throw new DomainError("Право задачи потеряно.",409);
      const permit=(await db.query<StopPermit>(`INSERT INTO budget_halt_permits(id,owner_id,business_id,halt_id,job_id,lease_token,cycle_id,campaign_id,operation,account_read,previous_read)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,[randomUUID(),job.owner_id,current.record.businessId,current.record.id,job.id,job.lease_token,current.cycleId,campaignId,operation,accountRead??null,previousRead??null])).rows[0]!;
      if(operation==="suspend")await recordEvent(db,job.owner_id,permit.business_id,`budget-stop-permit:${permit.id}`,"budget_campaign_stop_prepared",
        "Расходы достигли предела. Подготовлена защитная остановка кампании; команда и результат ещё не подтверждены.",
        {haltId:permit.halt_id,campaignId:permit.campaign_id,permitId:permit.id});
      return permit;
    });
  }

  /** One consumption per request. A crash here requires a fresh GET, never a blind POST retry. */
  async transmit(job:Job,permit:StopPermit):Promise<boolean>{
    return transaction(this.pool,async db=>{
      const current=await this.context(db,job);if(!current||current.cycleId!==permit.cycle_id)return false;
      const row=(await db.query<StopPermit>("SELECT * FROM budget_halt_permits WHERE id=$1 AND owner_id=$2 AND job_id=$3 AND lease_token=$4 AND expires_at>clock_timestamp()",[permit.id,job.owner_id,job.id,job.lease_token])).rows[0];
      if(!row||row.halt_id!==current.record.id)return false;
      if((await db.query("SELECT permit_id FROM budget_halt_receipts WHERE permit_id=$1",[row.id])).rowCount)return false;
      return(await db.query("INSERT INTO budget_halt_transmissions(permit_id,owner_id,business_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",[row.id,row.owner_id,row.business_id])).rowCount===1;
    });
  }

  async receipt(permit:StopPermit,result:StopReceipt){
    return transaction(this.pool,async db=>{
      const saved=(await db.query<{kind:string;state:string|null}>("SELECT kind,state FROM budget_halt_receipts WHERE permit_id=$1",[permit.id])).rows[0];
      const state=result.kind==="observed"?result.state:null;
      if(saved){if(saved.kind!==result.kind||saved.state!==state)throw new DomainError("Сохранённый факт нельзя заменить.",409);return;}
      await db.query("INSERT INTO budget_halt_receipts(permit_id,owner_id,business_id,kind,state) VALUES($1,$2,$3,$4,$5)",[permit.id,permit.owner_id,permit.business_id,result.kind,state]);
      if(permit.operation==="suspend")await recordEvent(db,permit.owner_id,permit.business_id,`budget-stop-response:${permit.id}`,"budget_campaign_stop_response",
        result.kind==="applied"?"Директ принял команду остановки. Подтверждение состояния ещё проверяется.":result.kind==="rejected"?"Директ отклонил команду остановки. Состояние кампании проверим повторно.":"Ответ на остановку неизвестен. Сначала проверим состояние кампании, затем решим, нужна ли новая команда.",
        {haltId:permit.halt_id,campaignId:permit.campaign_id,permitId:permit.id,result:result.kind});
    });
  }

  async confirm(job:Job,permit:StopPermit,state:"SUSPENDED"|"ENDED"|"ARCHIVED"):Promise<boolean>{
    return transaction(this.pool,async db=>{
      const current=await this.context(db,job);if(!current||current.cycleId!==permit.cycle_id)return false;
      if(permit.job_id!==job.id||permit.lease_token!==job.lease_token||permit.halt_id!==current.record.id)return false;
      if(!(await db.query("SELECT id FROM budget_halt_permits WHERE id=$1 AND expires_at>clock_timestamp()",[permit.id])).rowCount)return false;
      if((await db.query("SELECT permit_id FROM budget_halt_confirmations WHERE permit_id=$1",[permit.id])).rowCount)return true;
      await db.query("INSERT INTO budget_halt_confirmations(permit_id,owner_id,business_id,halt_id,campaign_id,state) VALUES($1,$2,$3,$4,$5,$6)",[permit.id,job.owner_id,permit.business_id,permit.halt_id,permit.campaign_id,state]);
      await recordEvent(db,job.owner_id,permit.business_id,`budget-stop-confirmed:${permit.id}`,"budget_campaign_stop_confirmed",
        state==="SUSPENDED"?"Повторное чтение Директа подтвердило остановку кампании. Денежный резерв сохранён.":state==="ENDED"?"Директ подтвердил: срок кампании закончился, показы не идут. Денежный резерв сохранён.":"Директ подтвердил: кампания в архиве, показы не идут. Денежный резерв сохранён.",
        {haltId:permit.halt_id,campaignId:permit.campaign_id,permitId:permit.id,state});
      return true;
    });
  }

  async complete(job:Job):Promise<boolean>{
    return transaction(this.pool,async db=>{
      const current=await this.context(db,job);if(!current)return false;
      if((await db.query(`SELECT value FROM budget_halt_records h,jsonb_array_elements_text(h.campaign_ids) WHERE h.id=$1
        AND NOT EXISTS(SELECT 1 FROM budget_halt_confirmations c WHERE c.halt_id=h.id AND c.owner_id=h.owner_id AND c.campaign_id=value::bigint)`,[current.record.id])).rowCount)return false;
      if(!await finishJob(db,job))return false;
      await recordEvent(db,job.owner_id,current.record.businessId,`budget-stop-finished:${current.record.id}`,"budget_protective_stop_completed",
        "Директ подтвердил отсутствие показов у всех кампаний этого бюджета. История сохранена; деньги автоматически не освобождались.",
        {haltId:current.record.id,planId:current.record.planId});return true;
    });
  }

  async defer(job:Job,seconds=60):Promise<boolean>{
    if(!Number.isSafeInteger(seconds)||seconds<1||seconds>3600)throw new RangeError("Неверное время повторной проверки");
    return transaction(this.pool,async db=>{
      await requireJobLease(db,job);
      return(await db.query("UPDATE jobs SET state='pending',attempts=0,run_after=clock_timestamp()+make_interval(secs=>$2),lease_token=NULL,lease_until=NULL,finished_at=NULL,last_error=NULL WHERE id=$1",[job.id,seconds])).rowCount===1;
    });
  }
}
