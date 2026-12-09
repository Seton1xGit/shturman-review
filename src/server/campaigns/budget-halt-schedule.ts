import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { transaction } from "../db";
import { BudgetHaltRecords } from "./budget-halts";

/** Fair bounded scheduling from actual fresh reports, not from demo thresholds. */
export class BudgetHaltSchedule {
  private cursor:string|null=null;
  private readonly records:BudgetHaltRecords;
  constructor(private readonly pool:Pool,private readonly configured:boolean){this.records=new BudgetHaltRecords(pool);}
  async schedule():Promise<number>{
    if(!this.configured)return 0;
    const rows=(await this.pool.query<{id:string;owner_id:string}>(`SELECT b.id,b.owner_id FROM budget_plans b
      WHERE b.starts_on<=(clock_timestamp() AT TIME ZONE 'Europe/Moscow')::date
        AND b.ends_on>=(clock_timestamp() AT TIME ZONE 'Europe/Moscow')::date AND ($1::uuid IS NULL OR b.id>$1::uuid)
      ORDER BY b.id LIMIT 50`,[this.cursor])).rows;
    this.cursor=rows.length===50?rows.at(-1)!.id:null;
    let scheduled=0;
    for(const row of rows){
      const prepared=await this.records.prepare(row.owner_id,row.id);if(!prepared.record)continue;
      const record=prepared.record;
      scheduled+=await transaction(this.pool,async db=>{
        const current=await this.records.readInTransaction(db,row.owner_id,record.id);if(!current.record.applicable)return 0;
        const inserted=await db.query(`INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload) VALUES($1,$2,'budget_review',$3,$4)
          ON CONFLICT(owner_id,dedupe_key) DO NOTHING`,[randomUUID(),row.owner_id,`budget-protective-stop:${record.id}`,JSON.stringify({action:"protective_stop",planId:record.planId,haltId:record.id})]);
        if(inserted.rowCount)return 1;
        // Recovery still starts with GET; never bypass the immutable prior send facts.
        const recovered=await db.query(`UPDATE jobs SET state=\'pending\',attempts=0,lease_token=NULL,lease_until=NULL,
          finished_at=NULL,last_error=NULL,run_after=clock_timestamp()
          WHERE owner_id=$1 AND dedupe_key=$2 AND kind=\'budget_review\' AND state=\'failed\'
            AND finished_at<=clock_timestamp()-interval \'60 seconds\' AND payload=$3::jsonb`,
          [row.owner_id,`budget-protective-stop:${record.id}`,JSON.stringify({action:"protective_stop",planId:record.planId,haltId:record.id})]);
        return recovered.rowCount??0;
      });
    }
    return scheduled;
  }
}
