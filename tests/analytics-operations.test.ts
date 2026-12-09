import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { migrate } from "../src/server/migrations";
import { AnalyticsOperations } from "../src/server/analytics/operations";
import { encryptToken } from "../src/server/auth/token-crypto";

const config={clientId:"fixture-app",clientSecret:"fixture-secret",encryptionKey:randomBytes(32).toString("base64")};
const owners:string[]=[];let pool:Pool;
beforeAll(async()=>{
  const database=process.env.TEST_DATABASE_URL;
  if(!database||!new URL(database).pathname.endsWith("_test")||database===process.env.DATABASE_URL)throw new Error("Нужна отдельная тестовая база");
  pool=new Pool({connectionString:database,max:5});await migrate(pool,process.env.AUTH_SECRET??"");
},60000);
afterAll(async()=>{if(pool){await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[owners]);await pool.end();}});
async function fixture(kind:"check_goal"|"lead_goal"|"counter"="check_goal") {
  const owner=randomUUID(),business=randomUUID(),sourceId=randomUUID(),id=randomUUID();owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Operation fixture\',$2,false,now(),now())',[owner,`${owner}@example.test`]);
  await pool.query("INSERT INTO businesses(id,owner_id,name,services,city,website,offer) VALUES($1,$2,'Салон','Уход','Город','https://salon.example.test','Услуги')",[business,owner]);
  const envelope=encryptToken(JSON.stringify({accessToken:"private-fixture-access"}),`${owner}:metrika:${business}:tokens:${sourceId}`,config.encryptionKey);
  if(kind==="counter")await pool.query("INSERT INTO metrika_connection_attempts(business_id,owner_id,id,state,tokens_envelope,counters,expires_at,token_expires_at) VALUES($1,$2,$3,'review',$4,'[]',now()+interval '10 minutes',now()+interval '1 hour')",[business,owner,sourceId,envelope]);
  else await pool.query("INSERT INTO metrika_connections(business_id,owner_id,id,counter_id,counter_name,site,time_zone_name,permission,status,tokens_envelope,token_expires_at,verified_at) VALUES($1,$2,$3,81,'Мой сайт','salon.example.test','Europe/Moscow','own','connected',$4,now()+interval '1 hour',now())",[business,owner,sourceId,envelope]);
  const service=new AnalyticsOperations(pool,config);const input={id,sourceId,kind};
  return {owner,business,sourceId,id,envelope,service,input};
}
async function claimed(kind:"check_goal"|"lead_goal"|"counter"="check_goal") {
  const f=await fixture(kind);await f.service.prepare(f.owner,f.business,f.input);
  const work=await f.service.work(f.owner,f.business,f.id);
  const claim=await f.service.claim(f.owner,f.business,f.id,work.tokenHash);
  return {...f,work,...claim};
}

describe("Сохранённые операции аналитики на PostgreSQL",()=>{
  it("сохраняет точное намерение до отправки, повтор не создаёт историю заново",async()=>{
    const f=await fixture();const first=await f.service.prepare(f.owner,f.business,f.input);
    expect(await f.service.prepare(f.owner,f.business,f.input)).toEqual(first);
    const row=(await pool.query("SELECT * FROM analytics_operations WHERE id=$1",[f.id])).rows[0];
    expect(row).toMatchObject({state:"prepared",claim_token:null,source_token_hash:null,may_have_applied:false,target_counter_id:"81"});
    expect(row.request_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(row.request_payload.goal).toMatchObject({type:"action",conditions:[{type:"exact",url:`shturman_check_${f.business.replaceAll("-","")}`}]});
    expect(JSON.stringify(row)).not.toContain("private-fixture-access");expect(JSON.stringify(row)).not.toContain(f.envelope);
    expect((await pool.query("SELECT id FROM audit_events WHERE owner_id=$1 AND kind='analytics_setup_prepared'",[f.owner])).rows).toHaveLength(1);
  });
  it("два нажатия дают только одно право отправки",async()=>{
    const f=await fixture();await f.service.prepare(f.owner,f.business,f.input);const work=await f.service.work(f.owner,f.business,f.id);
    const results=await Promise.allSettled([f.service.claim(f.owner,f.business,f.id,work.tokenHash),f.service.claim(f.owner,f.business,f.id,work.tokenHash)]);
    expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    expect(results.find(r=>r.status==="rejected")).toMatchObject({reason:{status:409}});
    const after=await new AnalyticsOperations(pool,config).work(f.owner,f.business,f.id);
    expect(after.operation).toMatchObject({state:"sending",mayHaveApplied:true});expect(after.accessToken).toBe("private-fixture-access");
    expect(after.claimToken).toBeTruthy();
  });
  it("потерянный ответ переживает перезапуск и запрещает второй запрос создания",async()=>{
    const f=await claimed();await f.service.finish(f.owner,f.business,f.id,f.claimToken,{state:"unknown"});
    const restarted=new AnalyticsOperations(pool,config);const recovered=await restarted.work(f.owner,f.business,f.id);
    expect(recovered.operation.state).toBe("unknown");expect(recovered.claimToken).toBe(f.claimToken);
    await expect(restarted.claim(f.owner,f.business,f.id,recovered.tokenHash)).rejects.toMatchObject({status:409});
    expect(await restarted.finish(f.owner,f.business,f.id,f.claimToken,{state:"verified",providerId:91})).toMatchObject({state:"verified",providerId:91});
  });
  it("подтверждение повторяется без дублей, поздний неизвестный ответ не затирает успех",async()=>{
    const f=await claimed();const result=await f.service.finish(f.owner,f.business,f.id,f.claimToken,{state:"verified",providerId:91});
    expect(await f.service.finish(f.owner,f.business,f.id,f.claimToken,{state:"verified",providerId:91})).toEqual(result);
    await expect(f.service.finish(f.owner,f.business,f.id,f.claimToken,{state:"unknown"})).rejects.toMatchObject({status:409});
    expect((await pool.query("SELECT id FROM audit_events WHERE owner_id=$1 AND kind='analytics_setup_verified'",[f.owner])).rows).toHaveLength(1);
  });
  it("не выдаёт чужие операции и не принимает чужой ответ",async()=>{
    const f=await claimed(),other=await fixture();
    expect(await f.service.list(other.owner,f.business)).toEqual([]);
    await expect(f.service.work(other.owner,f.business,f.id)).rejects.toMatchObject({status:404});
    await expect(f.service.finish(f.owner,f.business,f.id,randomUUID(),{state:"verified",providerId:91})).rejects.toMatchObject({status:409});
    expect(JSON.stringify(await f.service.list(f.owner,f.business))).not.toContain(f.claimToken);
    expect(JSON.stringify(await f.service.list(f.owner,f.business))).not.toContain(f.envelope);
  });
  it("разные номера одной настройки не обходят защиту от дублей",async()=>{
    const f=await fixture();const results=await Promise.allSettled([f.service.prepare(f.owner,f.business,f.input),f.service.prepare(f.owner,f.business,{...f.input,id:randomUUID()})]);
    expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);expect(results.find(r=>r.status==="rejected")).toMatchObject({reason:{status:409}});
    expect((await f.service.list(f.owner,f.business))).toHaveLength(1);
  });
  it("проверка установки и обращение имеют разные точные события",async()=>{
    const f=await fixture();await f.service.prepare(f.owner,f.business,f.input);
    const lead=await f.service.prepare(f.owner,f.business,{...f.input,id:randomUUID(),kind:"lead_goal"});
    const rows=(await pool.query("SELECT request_input FROM analytics_operations WHERE business_id=$1 ORDER BY kind",[f.business])).rows;
    expect(rows.map(r=>r.request_input.eventName)).toEqual([`shturman_check_${f.business.replaceAll("-","")}`,`shturman_lead_${f.business.replaceAll("-","")}`]);
    expect(lead.counterId).toBe(81);
  });
  it.each(["site","expired","disconnect","token"])("результат не применяется после изменения %s",async action=>{
    const f=await claimed();
    if(action==="site")await pool.query("UPDATE businesses SET website='https://other.example.test' WHERE id=$1",[f.business]);
    if(action==="expired")await pool.query("UPDATE metrika_connections SET token_expires_at=now()-interval '1 second' WHERE business_id=$1",[f.business]);
    if(action==="disconnect")await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1",[f.business]);
    if(action==="token")await pool.query("UPDATE metrika_connections SET tokens_envelope=$2 WHERE business_id=$1",[f.business,encryptToken(JSON.stringify({accessToken:"changed-private-access"}),`${f.owner}:metrika:${f.business}:tokens:${f.sourceId}`,config.encryptionKey)]);
    expect(await f.service.finish(f.owner,f.business,f.id,f.claimToken,{state:"verified",providerId:91})).toMatchObject({state:"stale",mayHaveApplied:true});
  });
  it("устаревший неизвестный результат запрещает повтор в новой версии подключения",async()=>{
    const f=await claimed();await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1",[f.business]);
    await f.service.finish(f.owner,f.business,f.id,f.claimToken,{state:"unknown"});
    const sourceId=randomUUID();const envelope=encryptToken(JSON.stringify({accessToken:"new-private-access"}),`${f.owner}:metrika:${f.business}:tokens:${sourceId}`,config.encryptionKey);
    await pool.query("UPDATE metrika_connections SET id=$2,status='connected',tokens_envelope=$3 WHERE business_id=$1",[f.business,sourceId,envelope]);
    const id=randomUUID();await f.service.prepare(f.owner,f.business,{...f.input,id,sourceId});const work=await f.service.work(f.owner,f.business,id);
    await expect(f.service.claim(f.owner,f.business,id,work.tokenHash)).rejects.toMatchObject({status:409});
  });
  it("сохранённые параметры нельзя тихо переписать даже прямым SQL",async()=>{
    const f=await fixture();await f.service.prepare(f.owner,f.business,f.input);
    await expect(pool.query("UPDATE analytics_operations SET request_payload='{}' WHERE id=$1",[f.id])).rejects.toMatchObject({code:"23514"});
    await expect(f.service.prepare(f.owner,f.business,{...f.input,kind:"lead_goal"})).rejects.toMatchObject({status:409});
  });
  it("нельзя подтвердить результат без отправки или с неверным номером",async()=>{
    const f=await fixture();await f.service.prepare(f.owner,f.business,f.input);
    await expect(f.service.finish(f.owner,f.business,f.id,randomUUID(),{state:"verified",providerId:91})).rejects.toMatchObject({status:409});
    await expect(f.service.finish(f.owner,f.business,f.id,randomUUID(),{state:"verified",providerId:0})).rejects.toThrow();
    expect((await f.service.list(f.owner,f.business))[0]?.state).toBe("prepared");
  });
  it("намерение создания счётчика сохраняет числовые флаги без отправки запроса",async()=>{
    const f=await fixture("counter");await f.service.prepare(f.owner,f.business,f.input);
    const work=await f.service.work(f.owner,f.business,f.id);
    expect(work.payload).toMatchObject({counter:{site2:{site:"salon.example.test"},code_options:{visor:0,clickmap:0}}});
    expect(work.operation).toMatchObject({state:"prepared",counterId:null});
  });
  it("новая попытка не обходит неизвестное создание прежнего счётчика",async()=>{
    const f=await claimed("counter");await f.service.finish(f.owner,f.business,f.id,f.claimToken,{state:"unknown"});
    const sourceId=randomUUID();const envelope=encryptToken(JSON.stringify({accessToken:"renewed-counter-access"}),`${f.owner}:metrika:${f.business}:tokens:${sourceId}`,config.encryptionKey);
    await pool.query("UPDATE metrika_connection_attempts SET id=$2,tokens_envelope=$3 WHERE business_id=$1",[f.business,sourceId,envelope]);
    const id=randomUUID();await f.service.prepare(f.owner,f.business,{...f.input,id,sourceId});const work=await f.service.work(f.owner,f.business,id);
    await expect(f.service.claim(f.owner,f.business,id,work.tokenHash)).rejects.toMatchObject({status:409});
  });
  it("известный отказ отделяется от потери ответа и не становится успехом",async()=>{
    const f=await claimed();expect(await f.service.finish(f.owner,f.business,f.id,f.claimToken,{state:"rejected"})).toMatchObject({state:"rejected",mayHaveApplied:false});
    await expect(f.service.finish(f.owner,f.business,f.id,f.claimToken,{state:"verified",providerId:91})).rejects.toMatchObject({status:409});
  });
});


describe("Смена сайта после подтверждённого создания счётчика",()=>{
  let changed:Awaited<ReturnType<typeof claimed>>,same:Awaited<ReturnType<typeof claimed>>;
  beforeAll(async()=>{
    changed=await claimed("counter");await changed.service.finish(changed.owner,changed.business,changed.id,changed.claimToken,{state:"verified",providerId:91});
    same=await claimed("counter");await same.service.finish(same.owner,same.business,same.id,same.claimToken,{state:"verified",providerId:92});
  },60000);
  async function next(f:Awaited<ReturnType<typeof claimed>>,website:string){
    const sourceId=randomUUID(),id=randomUUID();
    const envelope=encryptToken(JSON.stringify({accessToken:"renewed-site-access"}),`${f.owner}:metrika:${f.business}:tokens:${sourceId}`,config.encryptionKey);
    await pool.query("UPDATE businesses SET website=$2 WHERE id=$1",[f.business,website]);
    await pool.query("UPDATE metrika_connection_attempts SET id=$2,tokens_envelope=$3 WHERE business_id=$1",[f.business,sourceId,envelope]);
    await f.service.prepare(f.owner,f.business,{id,sourceId,kind:"counter"});const work=await f.service.work(f.owner,f.business,id);
    return {id,work};
  }
  it("разрешает новую операцию для другого домена после доказанного результата",async()=>{
    const {id,work}=await next(changed,"https://new-salon.example.test");
    expect(await changed.service.claim(changed.owner,changed.business,id,work.tokenHash)).toMatchObject({operation:{state:"sending"}});
  });
  it("смена пути в том же домене не обходит защиту от второго счётчика",async()=>{
    const {id,work}=await next(same,"https://salon.example.test/another-page");
    await expect(same.service.claim(same.owner,same.business,id,work.tokenHash)).rejects.toMatchObject({status:409});
  });
});
