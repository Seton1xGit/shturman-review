import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll,afterEach,beforeAll,expect,it } from "vitest";
import { migrate } from "../src/server/migrations";
import { createBudget,createBusiness } from "../src/server/businesses/store";
import { saveDraft,approveDraft } from "../src/server/campaigns/drafts";
import { preparePublication } from "../src/server/campaigns/publications";
import { DirectStatisticsCycles } from "../src/server/statistics/direct-cycles";
import { BudgetHaltRecords } from "../src/server/campaigns/budget-halts";

let pool:Pool;const owners:string[]=[];
const day=(date:Date)=>new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Moscow",year:"numeric",month:"2-digit",day:"2-digit"}).format(date);
beforeAll(async()=>{const url=process.env.TEST_DATABASE_URL;if(!url||!new URL(url).pathname.endsWith("_test")||url===process.env.DATABASE_URL)throw Error("Separate database required");pool=new Pool({connectionString:url,max:6});await migrate(pool,process.env.AUTH_SECRET??"");},120000);
afterEach(async()=>{await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[owners.splice(0)]);});
afterAll(async()=>{await pool?.end();});

async function fixture(amountRubles="5000",future=false){
  const owner=randomUUID(),business=randomUUID(),plan=randomUUID(),connection=randomUUID(),draftId=randomUUID(),execution=randomUUID();owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Budget test\',$2,false,now(),now())',[owner,`${owner}@example.test`]);
  await createBusiness(pool,owner,{id:business,name:"Салон",services:"Маникюр",city:"Москва",website:"https://example.test",offer:"Удобная запись"});
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','halt-test','RUB','CLIENT','connected','fixture-envelope',now())",[owner,connection]);
  const startsOn=day(new Date(Date.now()+(future?86400000:0))),endsOn=day(new Date(Date.now()+6*86400000));
  await createBudget(pool,owner,business,{id:plan,amountRubles,startsOn,endsOn});
  const draft=await saveDraft(pool,owner,{id:draftId,planId:plan,expectedRevision:0,operationId:randomUUID(),copy:{titles:["Услуги по записи"],texts:["Запишитесь на удобное время на сайте."],href:"https://example.test"}});
  const approved=await approveDraft(pool,owner,{id:draftId,expectedRevision:draft.revision,operationId:randomUUID()});
  const publication=await preparePublication(pool,owner,{draftId,expectedRevision:approved.revision,connectionId:connection,operationId:randomUUID()});
  await pool.query("INSERT INTO campaign_executions(id,owner_id,publication_id,operation_id,source_hash,connection_id,connection_version,request_hash) SELECT $1,owner_id,id,$2,source_hash,connection_id,connection_version,repeat('a',64) FROM campaign_publications WHERE id=$3",[execution,randomUUID(),publication.id]);
  await pool.query("INSERT INTO campaign_execution_steps(id,execution_id,ordinal,channel,kind,marker,params,params_hash,state,provider_id,dispatch_id,dispatched_at,verification) VALUES($1,$2,0,'search','create_campaign','halt-test','{}',repeat('b',64),'verified',777,$3,now(),$4)",[randomUUID(),execution,randomUUID(),JSON.stringify({id:777,matchesRequest:true,state:"OFF"})]);
  const cycles=new DirectStatisticsCycles(pool),service=new BudgetHaltRecords(pool),period={businessId:business,startsOn,endsOn:day(new Date())};
  const report=async(costKopecks:string,fetchedAt=new Date().toISOString())=>{
    const id=await cycles.prepare(owner,period),claim=await cycles.claim(owner,id);if(!claim)throw Error("Own fresh report claim required");
    await cycles.settle(owner,id,claim.leaseId,{state:"ready",snapshot:{fetchedAt,includesVAT:true,includesSubscriptionDiscount:true,preliminary:true,totals:{impressions:"100",clicks:"2",costKopecks}}});return id;
  };
  return{owner,business,plan,connection,execution,cycles,service,period,report,startsOn,endsOn,amountRubles};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
async function counts(f:Fixture){return(await pool.query("SELECT (SELECT count(*)::int FROM budget_halt_records WHERE owner_id=$1) records,(SELECT count(*)::int FROM audit_events WHERE owner_id=$1 AND kind='budget_halt_required') events",[f.owner])).rows[0];}

async function insertWithoutAudit(f:Fixture,cycleId:string,delta:string,campaigns:string[]){
  return pool.query(`INSERT INTO budget_halt_records(id,owner_id,business_id,plan_id,cycle_id,source_hash,context_hash,connection_id,connection_version,client_id,starts_on,ends_on,observed_until,limit_kopecks,cost_kopecks,campaign_ids,fetched_at)
    SELECT $1,c.owner_id,c.business_id,p.id,c.id,c.source_hash,repeat('e',64),
      (c.specification->'connection'->>'connectionId')::uuid,(c.specification->'connection'->>'connectionVersion')::uuid,c.specification->'connection'->>'clientId',
      p.starts_on,p.ends_on,c.ends_on,p.limit_kopecks,(c.snapshot->'totals'->>'costKopecks')::bigint+$4::bigint,$5::jsonb,(c.snapshot->>'fetchedAt')::timestamptz
    FROM direct_statistics_cycles c JOIN budget_plans p ON p.id=$2 AND p.owner_id=c.owner_id AND p.business_id=c.business_id WHERE c.id=$3`,
    [randomUUID(),f.plan,cycleId,delta,JSON.stringify(campaigns)]);
}

it.each([{cost:"0",recorded:false},{cost:"499999",recorded:false},{cost:"500000",recorded:true},{cost:"500001",recorded:true}])("порог $cost не подменяет отсутствие расхода",async({cost,recorded})=>{
  const f=await fixture();await f.report(cost);const result=await f.service.prepare(f.owner,f.plan);
  expect(result.state).toBe(recorded?"recorded":"not_recorded");expect(await counts(f)).toEqual({records:recorded?1:0,events:recorded?1:0});
  if(recorded)expect(result.record).toMatchObject({limitKopecks:"500000",observedCostKopecks:cost,campaignIds:["777"],applicable:true,dispatchAuthorized:false,canReleaseBudget:false});
});
it("большая сумма сохраняется без округления и не меняет деньги или задания",async()=>{
  const f=await fixture("90071992547409.93");await f.report("9007199254740993");
  const before=await pool.query("SELECT limit_kopecks,reserved_kopecks,settled_kopecks,(SELECT count(*)::int FROM jobs WHERE owner_id=$2) jobs FROM budget_plans WHERE id=$1",[f.plan,f.owner]);
  const result=await f.service.prepare(f.owner,f.plan);expect(result.record).toMatchObject({limitKopecks:"9007199254740993",observedCostKopecks:"9007199254740993"});
  expect((await pool.query("SELECT limit_kopecks,reserved_kopecks,settled_kopecks,(SELECT count(*)::int FROM jobs WHERE owner_id=$2) jobs FROM budget_plans WHERE id=$1",[f.plan,f.owner])).rows).toEqual(before.rows);
});
it("нет отчёта, новый pending и failed не используют прежний ready",async()=>{
  const f=await fixture();expect(await f.service.prepare(f.owner,f.plan)).toMatchObject({state:"not_recorded",reason:"report_unavailable"});
  await f.report("500000");const next=await f.cycles.prepare(f.owner,f.period);
  expect(await f.service.prepare(f.owner,f.plan)).toMatchObject({state:"not_recorded",reason:"report_unavailable"});
  const claim=await f.cycles.claim(f.owner,next);if(!claim)throw Error("Own report required");await f.cycles.settle(f.owner,next,claim.leaseId,{state:"failed",reason:"provider_error"});
  expect(await f.service.prepare(f.owner,f.plan)).toMatchObject({state:"not_recorded",reason:"report_unavailable"});expect(await counts(f)).toEqual({records:0,events:0});
});
it.each([{offset:-600000},{offset:60000}])("отвергает неподходящее время отчёта $offset",async({offset})=>{
  const f=await fixture();await f.report("500000",new Date(Date.now()+offset).toISOString());expect(await f.service.prepare(f.owner,f.plan)).toMatchObject({state:"not_recorded",reason:"report_stale"});expect(await counts(f)).toEqual({records:0,events:0});
});
it("будущий период не превращается в требование остановки",async()=>{const f=await fixture("5000",true);expect(await f.service.prepare(f.owner,f.plan)).toMatchObject({state:"not_recorded",reason:"future_period"});});
it("повтор, два обработчика и новый отчёт не дублируют требование",async()=>{
  const f=await fixture();await f.report("500000");const [a,b]=await Promise.all([f.service.prepare(f.owner,f.plan),f.service.prepare(f.owner,f.plan)]);expect(a.record?.id).toBe(b.record?.id);
  const next=await f.report("600000"),again=await f.service.prepare(f.owner,f.plan);expect(again.record?.id).toBe(a.record?.id);expect(again.record?.observedCostKopecks).toBe("500000");
  expect(await f.service.read(f.owner,a.record!.id)).toMatchObject({currentCycleId:next,record:{applicable:true,dispatchAuthorized:false}});expect(await counts(f)).toEqual({records:1,events:1});
});
it("коррекция расхода снимает применимость, история остаётся",async()=>{
  const f=await fixture();await f.report("500000");const a=await f.service.prepare(f.owner,f.plan);await f.report("400000");
  expect(await f.service.read(f.owner,a.record!.id)).toMatchObject({record:{applicable:false},reason:"under_limit"});expect(await counts(f)).toEqual({records:1,events:1});
});
it("изменение разрешения требует нового источника, чужие владелец и бюджет закрыты",async()=>{
  const f=await fixture();await f.report("500000");const a=await f.service.prepare(f.owner,f.plan);
  await expect(f.service.prepare(randomUUID(),f.plan)).rejects.toMatchObject({status:404});await expect(f.service.read(randomUUID(),a.record!.id)).rejects.toMatchObject({status:404});
  await pool.query("UPDATE direct_connections SET tokens_envelope='new-fixture-envelope' WHERE owner_id=$1",[f.owner]);
  expect(await f.service.read(f.owner,a.record!.id)).toMatchObject({record:{applicable:false}});
  await f.report("500000");const b=await f.service.prepare(f.owner,f.plan);expect(b.record?.id).not.toBe(a.record?.id);expect(await counts(f)).toEqual({records:2,events:2});
});
it("запись и аудит отменяются вместе при настоящей ошибке базы",async()=>{
  const f=await fixture();await f.report("500000");const suffix=randomUUID().replaceAll("-","");
  await pool.query(`CREATE FUNCTION fail_halt_${suffix}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id='${f.owner}' AND NEW.kind='budget_halt_required' THEN RAISE EXCEPTION 'fixture audit failure' USING ERRCODE='23514'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_halt_${suffix} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION fail_halt_${suffix}()`);
  try{await expect(f.service.prepare(f.owner,f.plan)).rejects.toMatchObject({code:"23514",message:"fixture audit failure"});expect(await counts(f)).toEqual({records:0,events:0});}
  finally{await pool.query(`DROP TRIGGER fail_halt_${suffix} ON audit_events; DROP FUNCTION fail_halt_${suffix}()`);}
  expect((await f.service.prepare(f.owner,f.plan)).state).toBe("recorded");
});
it("SQL не допускает чужие суммы/кампании и отсутствие собственной истории",async()=>{
  const f=await fixture(),cycleId=await f.report("500000");
  await expect(insertWithoutAudit(f,cycleId,"1",["777"])).rejects.toMatchObject({code:"23514",message:"Own current complete budget report required"});
  await expect(insertWithoutAudit(f,cycleId,"0",["999"])).rejects.toMatchObject({code:"23514",message:"Exact report campaigns required"});
  await expect(insertWithoutAudit(f,cycleId,"0",["777"])).rejects.toMatchObject({code:"23514",message:"Budget halt needs its own audit record"});
  expect(await counts(f)).toEqual({records:0,events:0});
  expect((await f.service.prepare(f.owner,f.plan)).state).toBe("recorded");
});
it("SQL также не принимает прежний ready при новом pending",async()=>{
  const f=await fixture(),old=await f.report("500000");await f.cycles.prepare(f.owner,f.period);
  await expect(insertWithoutAudit(f,old,"0",["777"])).rejects.toMatchObject({code:"23514",message:"Own current complete budget report required"});
  expect(await counts(f)).toEqual({records:0,events:0});
});
it("запись совместима с одновременным повтором создания бюджета",async()=>{
  const f=await fixture();await f.report("500000");
  const [record,id]=await Promise.all([f.service.prepare(f.owner,f.plan),createBudget(pool,f.owner,f.business,{id:f.plan,amountRubles:f.amountRubles,startsOn:f.startsOn,endsOn:f.endsOn})]);
  expect(record.state).toBe("recorded");expect(id).toBe(f.plan);expect(await counts(f)).toEqual({records:1,events:1});
});
it("история неизменяема, чтение не требует второго соединения",async()=>{
  const f=await fixture();await f.report("500000");const a=await f.service.prepare(f.owner,f.plan);
  await expect(pool.query("UPDATE budget_halt_records SET cost_kopecks=cost_kopecks+1 WHERE id=$1",[a.record!.id])).rejects.toMatchObject({code:"23514",message:"Budget halt records are immutable"});
  await expect(pool.query("DELETE FROM budget_halt_records WHERE id=$1",[a.record!.id])).rejects.toMatchObject({code:"23514",message:"Budget halt records are immutable"});
  const single=new Pool({connectionString:process.env.TEST_DATABASE_URL,max:1,connectionTimeoutMillis:2000});
  try{expect(await new BudgetHaltRecords(single).read(f.owner,a.record!.id)).toMatchObject({record:{applicable:true}});}finally{await single.end();}
});
