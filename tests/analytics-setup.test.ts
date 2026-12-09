import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { migrate } from "../src/server/migrations";
import { encryptToken } from "../src/server/auth/token-crypto";
import { AnalyticsSetup } from "../src/server/analytics/setup";
import { counterCreationRequest } from "../src/server/integrations/metrika-management";

const config={clientId:"fixture-app",clientSecret:"fixture-secret",encryptionKey:randomBytes(32).toString("base64")};
let pool:Pool;const owners:string[]=[];
type Counter={id:number;name:string;site2:{site:string};status:string;permission:string;time_zone_name:string;code:string;autogoals_enabled:boolean;code_options:{visor:number;clickmap:number}};
type Goal={id:number;name:string;type:string;conditions:{type:string;url:string}[]};
beforeAll(async()=>{
  const database=process.env.TEST_DATABASE_URL;
  if(!database||!new URL(database).pathname.endsWith("_test")||database===process.env.DATABASE_URL)throw new Error("Нужна отдельная тестовая база");
  pool=new Pool({connectionString:database,max:5});await migrate(pool,process.env.AUTH_SECRET??"");
},60000);
afterAll(async()=>{if(pool){await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[owners]);await pool.end();}});
async function fixture(kind:"counter"|"check_goal"|"lead_goal"="check_goal") {
  const owner=randomUUID(),business=randomUUID(),sourceId=randomUUID(),id=randomUUID();owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Setup fixture\',$2,false,now(),now())',[owner,`${owner}@example.test`]);
  await pool.query("INSERT INTO businesses(id,owner_id,name,services,city,website,offer) VALUES($1,$2,'Салон','Уход','Город','https://salon.example.test','Услуги')",[business,owner]);
  const envelope=encryptToken(JSON.stringify({accessToken:"fixture-private-setup-token"}),`${owner}:metrika:${business}:tokens:${sourceId}`,config.encryptionKey);
  if(kind==="counter")await pool.query("INSERT INTO metrika_connection_attempts(business_id,owner_id,id,state,tokens_envelope,counters,expires_at,token_expires_at) VALUES($1,$2,$3,'review',$4,'[]',now()+interval '10 minutes',now()+interval '1 hour')",[business,owner,sourceId,envelope]);
  else await pool.query("INSERT INTO metrika_connections(business_id,owner_id,id,counter_id,counter_name,site,time_zone_name,permission,status,tokens_envelope,token_expires_at,verified_at) VALUES($1,$2,$3,81,'Мой сайт','salon.example.test','Europe/Moscow','own','connected',$4,now()+interval '1 hour',now())",[business,owner,sourceId,envelope]);
  const counter:Counter={id:81,name:"Мой сайт",site2:{site:"salon.example.test"},status:"Active",permission:"own",time_zone_name:"Europe/Moscow",code:"<script>fixture counter</script>",autogoals_enabled:false,code_options:{visor:0,clickmap:0}};
  const provider={counters:kind==="counter"?[] as Counter[]:[counter],goals:[] as Goal[],failure:"",afterPost:async()=>{},afterGoalRead:async()=>{}};
  const requests:{method:string;path:string}[]=[];
  const fetcher=vi.fn<typeof fetch>(async(url,options)=>{
    const path=new URL(String(url)).pathname,method=options?.method??"GET";requests.push({method,path});
    if(method==="POST") {
      if(provider.failure==="reject")return Response.json({message:"fixture-private-setup-token"},{status:400});
      if(provider.failure==="quota")return new Response(null,{status:429,headers:{"Retry-After":"60"}});
      if(provider.failure==="before-save")throw new Error("fixture-private-setup-token");
      const body=JSON.parse(String(options?.body));
      const result=path.endsWith("/counters")?{counter:{...counter,...body.counter,id:91}}:{goal:{...body.goal,id:101}};
      if("counter" in result)provider.counters.push(result.counter);else provider.goals.push(result.goal);
      await provider.afterPost();
      if(provider.failure==="after-save")throw new Error("fixture-private-setup-token");
      return Response.json(result);
    }
    if(path.endsWith("/counters"))return Response.json({rows:provider.counters.length,counters:provider.counters});
    if(path.endsWith("/goals")){await provider.afterGoalRead();return Response.json({goals:provider.goals});}
    return Response.json({counter:provider.counters.find(item=>path.endsWith(`/${item.id}`))});
  });
  const service=new AnalyticsSetup(pool,config,fetcher),input={id,sourceId,kind};
  const writes=()=>requests.filter(request=>request.method==="POST");
  const exactGoal=(goalId=101):Goal=>({id:goalId,name:kind==="check_goal"?"Проверка установки — Штурман":"Обращение — Штурман",type:"action",conditions:[{type:"exact",url:`shturman_${kind==="check_goal"?"check":"lead"}_${business.replaceAll("-","")}`}]});
  return {owner,business,sourceId,id,service,input,provider,requests,fetcher,writes,exactGoal};
}

describe("Создание и сверка через сохранённые операции",()=>{
  it("создаёт цель один раз и подтверждает отдельным чтением",async()=>{
    const f=await fixture();expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"verified",providerId:101});
    expect(f.writes()).toHaveLength(1);expect(f.requests.at(-1)).toMatchObject({method:"GET",path:"/management/v1/counter/81/goals"});
    expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"verified",providerId:101});expect(f.writes()).toHaveLength(1);
    expect(JSON.stringify(await f.service.list(f.owner,f.business))).not.toContain("fixture-private-setup-token");
  });
  it("повтор после потери ответа на сохранённую цель читает, но не создаёт дубль",async()=>{
    const f=await fixture();f.provider.failure="after-save";
    expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"unknown"});
    const restarted=new AnalyticsSetup(pool,config,f.fetcher);
    expect(await restarted.run(f.owner,f.business,f.input)).toMatchObject({state:"verified",providerId:101});expect(f.writes()).toHaveLength(1);
  });
  it("отсутствие объекта после неизвестного исхода не разрешает второй POST",async()=>{
    const f=await fixture();f.provider.failure="before-save";
    expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"unknown"});
    expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"unknown"});expect(f.writes()).toHaveLength(1);
  });
  it("параллельные команды не создают две цели",async()=>{
    const f=await fixture();const results=await Promise.allSettled([f.service.run(f.owner,f.business,f.input),f.service.run(f.owner,f.business,f.input)]);
    expect(results.some(result=>result.status==="fulfilled"&&result.value.state==="verified")).toBe(true);expect(f.writes()).toHaveLength(1);
  });
  it("существующая точная цель переиспользуется без изменений",async()=>{
    const f=await fixture();f.provider.goals=[f.exactGoal(191)];
    expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"verified",providerId:191});expect(f.writes()).toHaveLength(0);
  });
  it("несколько точных совпадений не превращаются в произвольный выбор",async()=>{
    const f=await fixture();f.provider.goals=[f.exactGoal(191),f.exactGoal(192)];
    expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"conflict",providerId:null});expect(f.writes()).toHaveLength(0);
  });
  it.each(["reject","quota"])("известный отказ %s не повторяется автоматически",async failure=>{
    const f=await fixture();f.provider.failure=failure;
    expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"rejected",mayHaveApplied:false});
    expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"rejected"});expect(f.writes()).toHaveLength(1);
    const history=(await pool.query("SELECT explanation,details FROM audit_events WHERE owner_id=$1",[f.owner])).rows;
    expect(JSON.stringify(history)).not.toContain("fixture-private-setup-token");
  });
  it("чужой владелец не вызывает сеть",async()=>{
    const f=await fixture();await expect(f.service.run(randomUUID(),f.business,f.input)).rejects.toMatchObject({status:404});expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("отозванные права площадки не допускают отправку",async()=>{
    const f=await fixture();f.provider.counters[0]!.permission="view";
    await expect(f.service.run(f.owner,f.business,f.input)).rejects.toMatchObject({status:403});expect(f.writes()).toHaveLength(0);
    expect((await f.service.list(f.owner,f.business))[0]?.state).toBe("prepared");
  });
  it("истечение разрешения во время чтения блокирует создание",async()=>{
    const f=await fixture();f.provider.afterGoalRead=async()=>{await pool.query("UPDATE metrika_connections SET token_expires_at=now()-interval '1 second' WHERE business_id=$1",[f.business]);};
    await expect(f.service.run(f.owner,f.business,f.input)).rejects.toMatchObject({status:409});expect(f.writes()).toHaveLength(0);
  });
  it("отключение во время отправки сохраняет устаревший результат без привязки",async()=>{
    const f=await fixture();f.provider.afterPost=async()=>{await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1",[f.business]);};
    expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"stale",mayHaveApplied:true});expect(f.writes()).toHaveLength(1);
  });
  it("на время сети не держит блокировку бизнеса",async()=>{
    const f=await fixture();f.provider.afterPost=async()=>{
      const client=await pool.connect();try{await client.query("BEGIN");await client.query("SET LOCAL lock_timeout='500ms'");await client.query("UPDATE businesses SET offer='Обновлённое предложение' WHERE id=$1",[f.business]);await client.query("COMMIT");}catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
    };
    expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"verified"});
  });
  it("создаёт счётчик и подключает его штатной функцией без повторного создания",async()=>{
    const f=await fixture("counter");
    expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"verified",providerId:91,connectionConfirmed:true});
    expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"verified",providerId:91,connectionConfirmed:true});
    expect(f.writes()).toHaveLength(1);
    expect((await pool.query("SELECT counter_id::text,status FROM metrika_connections WHERE business_id=$1",[f.business])).rows[0]).toEqual({counter_id:"91",status:"connected"});
  });
  it("восстанавливает созданный счётчик после потери ответа, затем подключает",async()=>{
    const f=await fixture("counter");f.provider.failure="after-save";
    expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"unknown"});
    expect(await new AnalyticsSetup(pool,config,f.fetcher).run(f.owner,f.business,f.input)).toMatchObject({state:"verified",providerId:91,connectionConfirmed:true});
    expect(f.writes()).toHaveLength(1);
  });
  it("совпавший маркер счётчика с неверными настройками не создаёт другой объект",async()=>{
    const f=await fixture("counter");const expected=counterCreationRequest({name:"Салон",website:"https://salon.example.test",operationId:f.id}).counter;
    f.provider.counters=[{...expected,id:91,status:"Active",permission:"own",code:"counter code",autogoals_enabled:true}];
    expect(await f.service.run(f.owner,f.business,f.input)).toMatchObject({state:"unknown"});expect(f.writes()).toHaveLength(0);
  });
});
