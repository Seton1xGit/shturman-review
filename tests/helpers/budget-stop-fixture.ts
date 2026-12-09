import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { createBudget,createBusiness } from "../../src/server/businesses/store";
import { saveDraft,approveDraft } from "../../src/server/campaigns/drafts";
import { preparePublication } from "../../src/server/campaigns/publications";
import { DirectStatisticsCycles } from "../../src/server/statistics/direct-cycles";
import { encryptToken } from "../../src/server/auth/token-crypto";
import { BudgetHaltSchedule } from "../../src/server/campaigns/budget-halt-schedule";
import type { Job } from "../../src/server/jobs/store";

export const stopConfig={clientId:"fixture",clientSecret:"fixture",encryptionKey:Buffer.alloc(32,54).toString("base64")};
const day=(date:Date)=>new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Moscow",year:"numeric",month:"2-digit",day:"2-digit"}).format(date);
export async function budgetStopFixture(pool:Pool,owners:string[],campaignIds=[777]){
  const owner=randomUUID(),business=randomUUID(),plan=randomUUID(),connection=randomUUID(),draftId=randomUUID(),execution=randomUUID();owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Stop test\',$2,false,now(),now())',[owner,`${owner}@example.test`]);
  await createBusiness(pool,owner,{id:business,name:"Салон",services:"Маникюр",city:"Москва",website:"https://example.test",offer:"Удобная запись"});
  const envelope=encryptToken(JSON.stringify({accessToken:"stop-fixture-token"}),`${owner}:direct:tokens:${connection}`,stopConfig.encryptionKey);
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','stop-test','RUB','CLIENT','connected',$3,now())",[owner,connection,envelope]);
  const startsOn=day(new Date()),endsOn=day(new Date(Date.now()+6*86400000));
  await createBudget(pool,owner,business,{id:plan,amountRubles:"5000",startsOn,endsOn});
  const draft=await saveDraft(pool,owner,{id:draftId,planId:plan,expectedRevision:0,operationId:randomUUID(),copy:{titles:["Услуги по записи"],texts:["Запишитесь на удобное время на сайте."],href:"https://example.test"}});
  const approved=await approveDraft(pool,owner,{id:draftId,expectedRevision:draft.revision,operationId:randomUUID()});
  const publication=await preparePublication(pool,owner,{draftId,expectedRevision:approved.revision,connectionId:connection,operationId:randomUUID()});
  await pool.query("INSERT INTO campaign_executions(id,owner_id,publication_id,operation_id,source_hash,connection_id,connection_version,request_hash) SELECT $1,owner_id,id,$2,source_hash,connection_id,connection_version,repeat('a',64) FROM campaign_publications WHERE id=$3",[execution,randomUUID(),publication.id]);
  for(const [ordinal,id] of campaignIds.entries())await pool.query("INSERT INTO campaign_execution_steps(id,execution_id,ordinal,channel,kind,marker,params,params_hash,state,provider_id,dispatch_id,dispatched_at,verification) VALUES($1,$2,$3,$8,'create_campaign',$4,'{}',repeat('b',64),'verified',$5,$6,now(),$7)",[randomUUID(),execution,ordinal,`stop-${ordinal}`,id,randomUUID(),JSON.stringify({id,matchesRequest:true,state:"ON"}),ordinal===0?"search":"network"]);
  const cycles=new DirectStatisticsCycles(pool),period={businessId:business,startsOn,endsOn:startsOn};
  const report=async(costKopecks="500000")=>{
    const id=await cycles.prepare(owner,period),claim=await cycles.claim(owner,id);if(!claim)throw Error("Own fresh report claim required");
    await cycles.settle(owner,id,claim.leaseId,{state:"ready",snapshot:{fetchedAt:new Date().toISOString(),includesVAT:true,includesSubscriptionDiscount:true,preliminary:true,totals:{impressions:"100",clicks:"2",costKopecks}}});return id;
  };
  await report();
  await new BudgetHaltSchedule(pool,true).schedule();
  const row=(await pool.query<{id:string}>("SELECT id FROM jobs WHERE owner_id=$1 AND payload->>'action'='protective_stop'",[owner])).rows[0];if(!row)throw Error("Protective job missing");
  const claim=async()=>(await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts",[row.id,randomUUID()])).rows[0]!;
  const money=async()=>(await pool.query("SELECT limit_kopecks,reserved_kopecks,settled_kopecks FROM budget_plans WHERE id=$1",[plan])).rows[0];
  return{owner,business,plan,connection,execution,cycles,period,report,claim,jobId:row.id,money};
}
