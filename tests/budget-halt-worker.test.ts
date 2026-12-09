import { Pool } from "pg";
import { afterAll,afterEach,beforeAll,expect,it,vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { BudgetHaltWorker } from "../src/server/campaigns/budget-halt-worker";
import { budgetStopFixture,stopConfig } from "./helpers/budget-stop-fixture";
let pool:Pool;const owners:string[]=[];
beforeAll(async()=>{const url=process.env.TEST_DATABASE_URL;if(!url||!new URL(url).pathname.endsWith("_test")||url===process.env.DATABASE_URL)throw Error("Separate database required");pool=new Pool({connectionString:url,max:6});await migrate(pool,process.env.AUTH_SECRET??"");},120000);
afterEach(async()=>{await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[owners.splice(0)]);});afterAll(async()=>{await pool?.end();});
type Fixture=Awaited<ReturnType<typeof budgetStopFixture>>;
function provider(options:{initial?:string;after?:string;wrongAccount?:boolean;wrongId?:boolean;unknownSend?:boolean;reject?:boolean;retry?:boolean;beforeGet?:()=>Promise<void>;afterSend?:()=>Promise<void>}={}){
  let sent=false;
  return vi.fn<typeof fetch>(async(input,init)=>{
    const url=new URL(String(input)),body=JSON.parse(String(init?.body));expect(url.origin).toBe("https://api.direct.yandex.com");expect(init?.signal).toBeInstanceOf(AbortSignal);
    if(url.pathname.endsWith("/clients"))return Response.json({result:{Clients:[{ClientId:options.wrongAccount?456:123,Login:"stop-test",Currency:"RUB",Type:"CLIENT",Archived:"NO"}]}});
    if(body.method==="get"){
      await options.beforeGet?.();
      return Response.json({result:{Campaigns:[{Id:options.wrongId?999:body.params.SelectionCriteria.Ids[0],State:sent?(options.after??"SUSPENDED"):(options.initial??"ON")}]}});
    }
    expect(body.method).toBe("suspend");sent=true;await options.afterSend?.();
    if(options.unknownSend)throw Error("Connection lost after request");
    if(options.retry)return new Response("Busy",{status:429,headers:{"Retry-After":"180"}});
    return Response.json({result:{SuspendResults:options.reject?[{Errors:[{Code:123,Message:"Denied"}]}]:[{Id:body.params.SelectionCriteria.Ids[0]}]}});
  });
}
const sends=(api:ReturnType<typeof provider>)=>api.mock.calls.filter(call=>JSON.parse(String(call[1]?.body)).method==="suspend");
async function confirmations(f:Fixture){return(await pool.query("SELECT campaign_id,state FROM budget_halt_confirmations WHERE owner_id=$1 ORDER BY campaign_id",[f.owner])).rows;}

it.each(["ON","OFF"])("после %s отправляет остановку и подтверждает отдельным чтением, деньги сохранены",async initial=>{
  const f=await budgetStopFixture(pool,owners),api=provider({initial}),before=await f.money();
  expect(await new BudgetHaltWorker(pool,stopConfig,api).run(await f.claim())).toBe(true);
  expect(api).toHaveBeenCalledTimes(4);expect(sends(api)).toHaveLength(1);expect(await confirmations(f)).toEqual([{campaign_id:"777",state:"SUSPENDED"}]);
  expect(await f.money()).toEqual(before);expect((await pool.query("SELECT state FROM jobs WHERE id=$1",[f.jobId])).rows[0].state).toBe("succeeded");
  expect((await pool.query("SELECT kind FROM audit_events WHERE owner_id=$1 AND kind LIKE 'budget_campaign_stop%' ORDER BY created_at",[f.owner])).rows.map(r=>r.kind)).toEqual(["budget_campaign_stop_prepared","budget_campaign_stop_response","budget_campaign_stop_confirmed"]);
});
it.each(["SUSPENDED","ENDED","ARCHIVED"])("подтверждает уже безопасное состояние %s без команды",async initial=>{
  const f=await budgetStopFixture(pool,owners),api=provider({initial});expect(await new BudgetHaltWorker(pool,stopConfig,api).run(await f.claim())).toBe(true);
  expect(sends(api)).toHaveLength(0);expect(await confirmations(f)).toEqual([{campaign_id:"777",state:initial}]);
});
it("принятая команда не становится подтверждённой остановкой при ответе ON",async()=>{
  const f=await budgetStopFixture(pool,owners),api=provider({after:"ON"});expect(await new BudgetHaltWorker(pool,stopConfig,api).run(await f.claim())).toBe(false);
  expect(sends(api)).toHaveLength(1);expect(await confirmations(f)).toEqual([]);
});
it("неизвестный исход не повторяет POST; следующий исполнитель читает SUSPENDED",async()=>{
  const f=await budgetStopFixture(pool,owners),api=provider({unknownSend:true}),worker=new BudgetHaltWorker(pool,stopConfig,api);
  expect(await worker.run(await f.claim())).toBe(false);expect(sends(api)).toHaveLength(1);expect(await confirmations(f)).toEqual([]);
  expect(await worker.run(await f.claim())).toBe(true);expect(sends(api)).toHaveLength(1);
  expect((await pool.query("SELECT kind FROM budget_halt_receipts r JOIN budget_halt_permits p ON p.id=r.permit_id WHERE p.owner_id=$1 AND p.operation='suspend'",[f.owner])).rows).toEqual([{kind:"unknown"}]);
});
it.each([{wrongAccount:true},{wrongId:true},{initial:"UNKNOWN"},{reject:true},{retry:true}])("чужой/неполный ответ, отказ и квота не подтверждают остановку: %j",async options=>{
  const f=await budgetStopFixture(pool,owners),api=provider(options);expect(await new BudgetHaltWorker(pool,stopConfig,api).run(await f.claim())).toBe(false);expect(await confirmations(f)).toEqual([]);
  expect(sends(api)).toHaveLength(options.reject||options.retry?1:0);
  if(options.retry)expect((await pool.query("SELECT extract(epoch FROM run_after-clock_timestamp())::float8 AS delay FROM jobs WHERE id=$1",[f.jobId])).rows[0].delay).toBeGreaterThan(170);
});
it("отзыв подключения при первом чтении сохраняет факт, но запрещает отправку",async()=>{
  const f=await budgetStopFixture(pool,owners),api=provider({beforeGet:async()=>{await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1",[f.owner]);}});
  expect(await new BudgetHaltWorker(pool,stopConfig,api).run(await f.claim())).toBe(false);expect(sends(api)).toHaveLength(0);expect(await confirmations(f)).toEqual([]);
  expect((await pool.query("SELECT count(*) FROM budget_halt_receipts r JOIN budget_halt_permits p ON p.id=r.permit_id WHERE p.owner_id=$1 AND r.kind='observed'",[f.owner])).rows[0].count).toBe("1");
});
it("потеря права после отправки не даёт старому обработчику подтверждать состояние",async()=>{
  const f=await budgetStopFixture(pool,owners),api=provider({afterSend:async()=>{await pool.query("UPDATE jobs SET lease_token=gen_random_uuid() WHERE id=$1",[f.jobId]);}});
  expect(await new BudgetHaltWorker(pool,stopConfig,api).run(await f.claim())).toBe(false);expect(api).toHaveBeenCalledTimes(3);expect(await confirmations(f)).toEqual([]);
  expect((await pool.query("SELECT count(*) FROM budget_halt_receipts r JOIN budget_halt_permits p ON p.id=r.permit_id WHERE p.owner_id=$1 AND r.kind='applied'",[f.owner])).rows[0].count).toBe("1");
  expect(await new BudgetHaltWorker(pool,stopConfig,api).run(await f.claim())).toBe(true);expect(sends(api)).toHaveLength(1);
});
it("коррекция расходов до отправки сохраняет историю, запрещая изменение",async()=>{
  const f=await budgetStopFixture(pool,owners),api=provider({beforeGet:async()=>{await f.report("499999");}});
  expect(await new BudgetHaltWorker(pool,stopConfig,api).run(await f.claim())).toBe(false);expect(sends(api)).toHaveLength(0);expect(await confirmations(f)).toEqual([]);
});
it("отмена сохраняет поздний ответ без следующего запроса",async()=>{
  const f=await budgetStopFixture(pool,owners),stop=new AbortController(),api=provider({afterSend:async()=>{stop.abort();}});
  expect(await new BudgetHaltWorker(pool,stopConfig,api,{signal:stop.signal}).run(await f.claim())).toBe(false);expect(api).toHaveBeenCalledTimes(3);expect(await confirmations(f)).toEqual([]);
});

it("частичный отказ не скрывает неостановленную кампанию и не повторяет остановку уже подтверждённой",async()=>{
  const f=await budgetStopFixture(pool,owners,[777,778]),states=new Map([[777,"ON"],[778,"ON"]]);let rejected=false;
  const api=vi.fn<typeof fetch>(async(input,init)=>{
    const url=new URL(String(input)),body=JSON.parse(String(init?.body));
    if(url.pathname.endsWith("/clients"))return Response.json({result:{Clients:[{ClientId:123,Login:"stop-test",Currency:"RUB",Type:"CLIENT",Archived:"NO"}]}});
    const id=body.params.SelectionCriteria.Ids[0] as number;
    if(body.method==="get")return Response.json({result:{Campaigns:[{Id:id,State:states.get(id)}]}});
    if(id===778&&!rejected){rejected=true;return Response.json({result:{SuspendResults:[{Errors:[{Code:123}]}]}});}
    states.set(id,"SUSPENDED");return Response.json({result:{SuspendResults:[{Id:id}]}});
  });
  const worker=new BudgetHaltWorker(pool,stopConfig,api);
  expect(await worker.run(await f.claim())).toBe(false);expect(await confirmations(f)).toEqual([{campaign_id:"777",state:"SUSPENDED"}]);
  expect(await worker.run(await f.claim())).toBe(true);expect(await confirmations(f)).toHaveLength(2);
  expect(sends(api).map(call=>JSON.parse(String(call[1]?.body)).params.SelectionCriteria.Ids[0])).toEqual([777,778,778]);
});
