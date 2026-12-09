import { randomBytes, randomUUID } from "node:crypto";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { migrate } from "../src/server/migrations";
import { MetrikaConnections } from "../src/server/connections/metrika";

const owner=randomUUID(),business=randomUUID();
const config={clientId:"fixture-app",clientSecret:"fixture-secret",encryptionKey:randomBytes(32).toString("base64")};
const counter={id:9876,name:"Новый счётчик",site:"salon.example.test",status:"Active",permission:"own",time_zone_name:"Europe/Moscow"};
let pool:Pool;
beforeAll(async()=>{
  const connectionString=process.env.TEST_DATABASE_URL;
  if(!connectionString||!new URL(connectionString).pathname.endsWith("_test")||connectionString===process.env.DATABASE_URL)throw new Error("Нужна отдельная тестовая база");
  pool=new Pool({connectionString,max:3});
  await migrate(pool,process.env.AUTH_SECRET??"");
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Refresh fixture\',$2,false,now(),now())',[owner,`${owner}@example.test`]);
  await pool.query("INSERT INTO businesses(id,owner_id,name,services,city,website,offer) VALUES($1,$2,'Салон','Уход','Город','https://salon.example.test','Услуги')",[business,owner]);
},60000);
afterAll(async()=>{if(pool){await pool.query('DELETE FROM "user" WHERE id=$1',[owner]);await pool.end();}});

async function pending(){
  await pool.query("UPDATE businesses SET website='https://salon.example.test' WHERE id=$1",[business]);
  const fetcher=vi.fn<typeof fetch>(async url=>String(url)==="https://oauth.yandex.ru/token"
    ?Response.json({token_type:"bearer",access_token:"fixture-access",expires_in:3600,scope:"metrika:read metrika:write"})
    :Response.json({rows:0,counters:[]}));
  const service=new MetrikaConnections(pool,config,fetcher);
  const attempt=await service.begin(owner,business);
  await service.redeem(owner,business,attempt.attemptId,"1234567");
  fetcher.mockClear();
  return {fetcher,service,id:attempt.attemptId};
}

describe("Обновление выбора после создания счётчика",()=>{
  it("новый счётчик становится доступен для штатного подтверждения",async()=>{
    const {fetcher,service,id}=await pending();
    fetcher.mockImplementation(async()=>Response.json({rows:1,counters:[counter]}));
    expect(await service.refreshCounters(owner,business,id)).toMatchObject({attemptId:id,counters:[{id:counter.id}]});
    expect((await service.confirm(owner,business,id,counter.id)).connection).toMatchObject({counter_id:String(counter.id),status:"connected"});
    expect(fetcher.mock.calls.every(([,options])=>options?.method==="GET")).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("не читает счётчики чужого владельца",async()=>{
    const {fetcher,service,id}=await pending();
    await expect(service.refreshCounters(randomUUID(),business,id)).rejects.toMatchObject({status:409});
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(["expires_at","token_expires_at"])("не читает после истечения %s",async column=>{
    const {fetcher,service,id}=await pending();
    await pool.query(`UPDATE metrika_connection_attempts SET ${column}=now()-interval '1 second' WHERE id=$1`,[id]);
    await expect(service.refreshCounters(owner,business,id)).rejects.toMatchObject({status:409});
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(["site","disconnect","new_attempt","token_expired"])("не сохраняет ответ, если во время чтения изменилось %s",async action=>{
    const {fetcher,service,id}=await pending();
    fetcher.mockImplementation(async()=>{
      if(action==="site")await pool.query("UPDATE businesses SET website='https://changed.example.test' WHERE id=$1",[business]);
      if(action==="disconnect")await service.disconnect(owner,business);
      if(action==="new_attempt")await service.begin(owner,business);
      if(action==="token_expired")await pool.query("UPDATE metrika_connection_attempts SET token_expires_at=now()-interval '1 second' WHERE id=$1",[id]);
      return Response.json({rows:1,counters:[counter]});
    });
    await expect(service.refreshCounters(owner,business,id)).rejects.toMatchObject({status:409});
    expect(fetcher).toHaveBeenCalledTimes(1);
    const row=(await pool.query("SELECT counters FROM metrika_connection_attempts WHERE id=$1",[id])).rows[0];
    if(row)expect(row.counters).toEqual([]);
  });
});
