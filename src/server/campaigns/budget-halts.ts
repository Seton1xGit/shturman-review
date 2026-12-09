import { createHash,randomUUID } from "node:crypto";
import type { Pool,PoolClient } from "pg";
import { z } from "zod";
import { formatRubles } from "../../lib/format-money";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import { DirectStatisticsCycles } from "../statistics/direct-cycles";

type Plan={id:string;business_id:string;limit_kopecks:string;starts_on:string;ends_on:string};
type Row=Plan&{plan_id:string;cycle_id:string;context_hash:string;source_hash:string;cost_kopecks:string;campaign_ids:string[];fetched_at:Date;created_at:Date};
type Reason="future_period"|"source_unavailable"|"report_unavailable"|"report_stale"|"under_limit";
type Evidence={ready:false;reason:Reason}|{ready:true;contextHash:string;sourceHash:string;cycleId:string;costKopecks:string;campaignIds:string[];fetchedAt:string;observedUntil:string;connection:{connectionId:string;connectionVersion:string;clientId:string}};

/** Durable cause of a future protective halt. Neither dispatch nor cash release is authorized. */
export class BudgetHaltRecords{
  private readonly cycles:DirectStatisticsCycles;
  constructor(private readonly pool:Pool,private readonly now:()=>Date=()=>new Date()){this.cycles=new DirectStatisticsCycles(pool,now);}

  private async owned(db:PoolClient,owner:string,id:string):Promise<Plan>{
    z.uuid().parse(id);
    if(!(await db.query('SELECT id FROM "user" WHERE id=$1 FOR KEY SHARE',[owner])).rowCount)throw new DomainError("Владелец не найден.",404);
    const p=(await db.query<Plan>("SELECT id,business_id,limit_kopecks,to_char(starts_on,'YYYY-MM-DD') starts_on,to_char(ends_on,'YYYY-MM-DD') ends_on FROM budget_plans WHERE id=$1 AND owner_id=$2 FOR UPDATE",[id,owner])).rows[0];
    if(!p)throw new DomainError("Бюджет не найден.",404);
    if(!(await db.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR SHARE",[p.business_id,owner])).rowCount)throw new DomainError("Бизнес не найден.",404);
    return p;
  }

  private async evidence(db:PoolClient,owner:string,p:Plan):Promise<Evidence>{
    const now=this.now();if(!Number.isFinite(now.getTime()))throw new DomainError("Не удалось определить время проверки.",503);
    const today=new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Moscow",year:"numeric",month:"2-digit",day:"2-digit"}).format(now);
    if(p.starts_on>today)return{ready:false,reason:"future_period"};
    const until=p.ends_on<today?p.ends_on:today;
    const current=await this.cycles.readInTransaction(db,owner,{businessId:p.business_id,startsOn:p.starts_on,endsOn:until});
    if(current.scope.state!=="ready"||!current.scope.connection)return{ready:false,reason:"source_unavailable"};
    const cycle=current.latest;
    if(!cycle||cycle.state!=="ready"||!cycle.snapshot)return{ready:false,reason:"report_unavailable"};
    const fetched=Date.parse(cycle.snapshot.fetchedAt),age=now.getTime()-fetched;
    if(!Number.isFinite(fetched)||age>300000||age< -5000)return{ready:false,reason:"report_stale"};
    const cost=cycle.snapshot.totals.costKopecks;
    if(BigInt(cost)<BigInt(p.limit_kopecks))return{ready:false,reason:"under_limit"};
    const campaignIds=current.scope.campaignIds.map(String),connection=current.scope.connection;
    const contextHash=createHash("sha256").update(JSON.stringify(["budget-halt:v1",owner,p.id,p.business_id,p.limit_kopecks,p.starts_on,p.ends_on,current.scope.sourceHash,connection,campaignIds])).digest("hex");
    return{ready:true,contextHash,sourceHash:current.scope.sourceHash,cycleId:cycle.id,costKopecks:cost,campaignIds,fetchedAt:cycle.snapshot.fetchedAt,observedUntil:until,connection};
  }

  private view(row:Row,applicable:boolean){
    return{id:row.id,planId:row.plan_id,businessId:row.business_id,sourceCycleId:row.cycle_id,
      limitKopecks:row.limit_kopecks,observedCostKopecks:row.cost_kopecks,campaignIds:[...row.campaign_ids],
      fetchedAt:row.fetched_at.toISOString(),recordedAt:row.created_at.toISOString(),applicable,
      dispatchAuthorized:false as const,canReleaseBudget:false as const};
  }

  async prepare(owner:string,planId:string){
    return transaction(this.pool,async db=>{
      const p=await this.owned(db,owner,planId),e=await this.evidence(db,owner,p);
      if(!e.ready)return{state:"not_recorded" as const,reason:e.reason,record:null};
      const existing=(await db.query<Row>("SELECT * FROM budget_halt_records WHERE owner_id=$1 AND plan_id=$2 AND context_hash=$3",[owner,p.id,e.contextHash])).rows[0];
      if(existing)return{state:"recorded" as const,reason:null,record:this.view(existing,true)};
      const id=randomUUID();
      const row=(await db.query<Row>(`INSERT INTO budget_halt_records(id,owner_id,business_id,plan_id,cycle_id,source_hash,context_hash,connection_id,connection_version,client_id,starts_on,ends_on,observed_until,limit_kopecks,cost_kopecks,campaign_ids,fetched_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,[id,owner,p.business_id,p.id,e.cycleId,e.sourceHash,e.contextHash,e.connection.connectionId,e.connection.connectionVersion,e.connection.clientId,p.starts_on,p.ends_on,e.observedUntil,p.limit_kopecks,e.costKopecks,JSON.stringify(e.campaignIds),e.fetchedAt])).rows[0]!;
      await recordEvent(db,owner,p.business_id,`budget-halt:${id}`,"budget_halt_required",`По последнему предварительному отчёту расходы достигли предела: ${formatRubles(e.costKopecks)} при бюджете ${formatRubles(p.limit_kopecks)}. Сохранено требование остановки; подтверждения остановки пока нет.`,
        {haltId:id,planId:p.id,cycleId:e.cycleId,limitKopecks:p.limit_kopecks,costKopecks:e.costKopecks});
      return{state:"recorded" as const,reason:null,record:this.view(row,true)};
    });
  }

  async read(owner:string,id:string){
    z.uuid().parse(id);
    return transaction(this.pool,db=>this.readInTransaction(db,owner,id));
  }

  /** Caller composes the owner/budget/business locks in the same transaction. */
  async readInTransaction(db:PoolClient,owner:string,id:string){
    z.uuid().parse(id);
    const locator=(await db.query<{plan_id:string}>("SELECT plan_id FROM budget_halt_records WHERE id=$1 AND owner_id=$2",[id,owner])).rows[0];
    if(!locator)throw new DomainError("Требование остановки не найдено.",404);
    const p=await this.owned(db,owner,locator.plan_id);
    const row=(await db.query<Row>("SELECT * FROM budget_halt_records WHERE id=$1 AND owner_id=$2",[id,owner])).rows[0];
    if(!row)throw new DomainError("Требование остановки не найдено.",404);
    const e=await this.evidence(db,owner,p);
    return{record:this.view(row,e.ready&&e.contextHash===row.context_hash),currentCycleId:e.ready?e.cycleId:null,
      reason:!e.ready?e.reason:e.contextHash!==row.context_hash?"source_changed" as const:null};
  }
}
