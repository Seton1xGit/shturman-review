import { Pool } from "pg";
import { afterAll,afterEach,beforeAll,expect,it,vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { BudgetHaltSchedule } from "../src/server/campaigns/budget-halt-schedule";
import { runWorker } from "../src/server/jobs/worker-loop";
import { budgetStopFixture,stopConfig } from "./helpers/budget-stop-fixture";
let pool:Pool;const owners:string[]=[];
beforeAll(async()=>{const url=process.env.TEST_DATABASE_URL;if(!url||!new URL(url).pathname.endsWith("_test")||url===process.env.DATABASE_URL)throw Error("Separate database required");pool=new Pool({connectionString:url,max:6});await migrate(pool,process.env.AUTH_SECRET??"");},120000);
afterEach(async()=>{await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[owners.splice(0)]);});afterAll(async()=>{await pool?.end();});
it("расписание не дублирует задачу и не требует разрешения новых расходов",async()=>{
  const f=await budgetStopFixture(pool,owners),schedule=new BudgetHaltSchedule(pool,true);
  expect(await Promise.all([schedule.schedule(),schedule.schedule()])).toEqual([0,0]);
  expect((await pool.query("SELECT count(*) FROM jobs WHERE owner_id=$1 AND payload->>'action'='protective_stop'",[f.owner])).rows[0].count).toBe("1");
});
it("без настроенного прямого клиента расписание ничего не создаёт",async()=>{
  const f=await budgetStopFixture(pool,owners);await pool.query("DELETE FROM jobs WHERE id=$1",[f.jobId]);
  expect(await new BudgetHaltSchedule(pool,false).schedule()).toBe(0);
  expect((await pool.query("SELECT count(*) FROM jobs WHERE owner_id=$1 AND payload->>'action'='protective_stop'",[f.owner])).rows[0].count).toBe("0");
});
it("расход ниже порога не порождает защитную задачу",async()=>{
  const f=await budgetStopFixture(pool,owners);await pool.query("DELETE FROM jobs WHERE id=$1",[f.jobId]);await f.report("499999");
  expect(await new BudgetHaltSchedule(pool,true).schedule()).toBe(0);
  expect((await pool.query("SELECT count(*) FROM jobs WHERE owner_id=$1 AND payload->>'action'='protective_stop'",[f.owner])).rows[0].count).toBe("0");
});
it("обычный runWorker сам планирует и исполняет остановку, без отдельной тестовой двери",async()=>{
  const f=await budgetStopFixture(pool,owners);await pool.query("DELETE FROM jobs WHERE id=$1",[f.jobId]);
  await pool.query("UPDATE jobs SET run_after=clock_timestamp()+interval '1 day' WHERE owner_id=$1",[f.owner]);
  const stop=new AbortController();let sent=false,finished=false;
  const api=vi.fn<typeof fetch>(async(input,init)=>{
    const url=new URL(String(input)),body=JSON.parse(String(init?.body));
    if(url.pathname.endsWith("/clients"))return Response.json({result:{Clients:[{ClientId:123,Login:"stop-test",Currency:"RUB",Type:"CLIENT",Archived:"NO"}]}});
    if(url.pathname.endsWith("/campaigns")&&body.method==="get")return Response.json({result:{Campaigns:[{Id:777,State:sent?"SUSPENDED":"ON"}]}});
    if(url.pathname.endsWith("/campaigns")&&body.method==="suspend"){sent=true;return Response.json({result:{SuspendResults:[{Id:777}]}});}
    throw Error("No unrelated fixture provider");
  });
  const timer=setTimeout(()=>stop.abort(),10000);
  try{
    await runWorker(pool,stopConfig,api,{signal:stop.signal,heartbeat:async()=>{},log:message=>{
      if(message==="Проверка бюджета завершена."){finished=true;stop.abort();}
    }});
  }finally{clearTimeout(timer);stop.abort();}
  expect(finished).toBe(true);expect(sent).toBe(true);
  expect((await pool.query("SELECT state FROM jobs WHERE owner_id=$1 AND payload->>'action'='protective_stop'",[f.owner])).rows).toEqual([{state:"succeeded"}]);
  expect((await pool.query("SELECT state FROM budget_halt_confirmations WHERE owner_id=$1",[f.owner])).rows).toEqual([{state:"SUSPENDED"}]);
},15000);

it("после сбоя процесса расписание восстанавливает только своё исчерпанное задание",async()=>{
  const f=await budgetStopFixture(pool,owners);
  await pool.query("UPDATE jobs SET state='failed',attempts=max_attempts,finished_at=clock_timestamp()-interval '61 seconds' WHERE id=$1",[f.jobId]);
  expect(await new BudgetHaltSchedule(pool,true).schedule()).toBe(1);
  expect((await pool.query("SELECT state,attempts FROM jobs WHERE id=$1",[f.jobId])).rows[0]).toEqual({state:"pending",attempts:0});
});
