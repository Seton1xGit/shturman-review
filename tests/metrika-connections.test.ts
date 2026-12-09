import { randomBytes, randomUUID } from "node:crypto";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { migrate } from "../src/server/migrations";
import { eligibleCounters, MetrikaConnections, metrikaConfiguration } from "../src/server/connections/metrika";
import { authorizationLink, exchangeCode } from "../src/server/integrations/yandex-oauth";

const owner=randomUUID(),other=randomUUID(),business=randomUUID(),otherBusiness=randomUUID();
const config={clientId:"metrika-fixture-app",clientSecret:"fixture-private",encryptionKey:randomBytes(32).toString("base64")};
const counter={id:12345,name:"Мой сайт",site:"salon.example.test",status:"Active" as const,permission:"own" as const,time_zone_name:"Europe/Moscow"};
const access="fixture-metrika-access";
let pool:Pool;
function fixtureFetch(counters:unknown[]=[counter]) {
  return vi.fn<typeof fetch>(async url=>String(url)==="https://oauth.yandex.ru/token"
    ? Response.json({token_type:"bearer",access_token:access,refresh_token:"fixture-refresh",expires_in:3600,scope:"metrika:read metrika:write"})
    : Response.json({rows:counters.length,counters}));
}
beforeAll(async()=>{
  const connectionString=process.env.TEST_DATABASE_URL;
  if(!connectionString || !new URL(connectionString).pathname.endsWith("_test") || connectionString===process.env.DATABASE_URL) throw new Error("Нужна отдельная тестовая база");
  pool=new Pool({connectionString,max:5});
  await migrate(pool,process.env.AUTH_SECRET??"");
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Metrika A\',$2,false,now(),now()),($3,\'Metrika B\',$4,false,now(),now())',[owner,`${owner}@example.test`,other,`${other}@example.test`]);
  await pool.query("INSERT INTO businesses(id,owner_id,name,services,city,website,offer) VALUES($1,$2,'Салон','Уход','Город','https://salon.example.test','Услуги'),($3,$4,'Другой','Уход','Город','https://other.example.test','Услуги')",[business,owner,otherBusiness,other]);
},60000);
afterAll(async()=>{if(pool){await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[[owner,other]]);await pool.end();}});

describe("Разрешения и подбор счётчика Метрики",()=>{
  it("отдельные настройки и права не смешиваются с Директом",async()=>{
    expect(metrikaConfiguration({})).toBeNull();
    expect(metrikaConfiguration({YANDEX_DIRECT_CLIENT_ID:config.clientId,YANDEX_DIRECT_CLIENT_SECRET:config.clientSecret,TOKEN_ENCRYPTION_KEY:config.encryptionKey})).toBeNull();
    expect(metrikaConfiguration({YANDEX_METRIKA_CLIENT_ID:config.clientId,YANDEX_METRIKA_CLIENT_SECRET:config.clientSecret,TOKEN_ENCRYPTION_KEY:config.encryptionKey})).toEqual(config);
    const url=new URL(authorizationLink(config.clientId,"v".repeat(43),"metrika"));
    expect(url.searchParams.get("scope")).toBe("metrika:read metrika:write");
    expect(url.searchParams.get("code_challenge")).toHaveLength(43);
    const incomplete=vi.fn<typeof fetch>(async()=>Response.json({token_type:"bearer",access_token:access,expires_in:3600,scope:"direct:api metrika:read"}));
    await expect(exchangeCode(config,"1234567","v".repeat(43),incomplete,"metrika")).rejects.toThrow("разрешения Метрики");
  });
  it("только действующие счётчики с полным доступом, точным доменом и известным поясом",()=>{
    const invalid=[{...counter,id:2,permission:"view" as const},{...counter,id:3,status:"Deleted" as const},{...counter,id:4,site:"salon.example.test.evil.test"},{...counter,id:5,site:"www.salon.example.test"},{...counter,id:6,time_zone_name:"Invalid/Zone"},{...counter,id:7,site:"ftp://salon.example.test"},{...counter,id:8,site:"https://salon.example.test:444"}];
    expect(eligibleCounters([counter,...invalid],"https://salon.example.test/book")).toEqual([{id:12345,name:counter.name,site:counter.site,timeZone:"Europe/Moscow",permission:"own"}]);
    expect(eligibleCounters([counter],"invalid site")).toEqual([]);
  });
});
describe("Подключение Метрики на настоящей PostgreSQL",()=>{
  it("не разрешает подключение без настроек и для чужого бизнеса",async()=>{
    await expect(new MetrikaConnections(pool,null).begin(owner,business)).rejects.toMatchObject({status:503});
    const fetcher=fixtureFetch();const service=new MetrikaConnections(pool,config,fetcher);
    await expect(service.begin(other,business)).rejects.toMatchObject({status:404});
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("шифрует попытку, изолирует владельца и не раскрывает ключи",async()=>{
    const service=new MetrikaConnections(pool,config,fixtureFetch());const attempt=await service.begin(owner,business);
    const stored=(await pool.query('SELECT verifier_envelope FROM metrika_connection_attempts WHERE business_id=$1',[business])).rows[0];
    expect(stored.verifier_envelope).toMatch(/^v1\./);
    expect(JSON.stringify(await service.state(owner,business))).not.toContain(stored.verifier_envelope);
    expect((await service.state(other,business)).attempt).toBeNull();
    await expect(service.redeem(other,business,attempt.attemptId,"1234567")).rejects.toMatchObject({status:409});
  });
  it("старый и истёкший код не обменивает",async()=>{
    const fetcher=fixtureFetch();const service=new MetrikaConnections(pool,config,fetcher);
    const old=await service.begin(owner,business);const current=await service.begin(owner,business);
    await expect(service.redeem(owner,business,old.attemptId,"1234567")).rejects.toMatchObject({status:409});
    await pool.query("UPDATE metrika_connection_attempts SET expires_at=now()-interval '1 second' WHERE business_id=$1",[business]);
    await expect(service.redeem(owner,business,current.attemptId,"1234567")).rejects.toMatchObject({status:409});
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("код обменивает один раз, сохраняет выбранный счётчик и историю без секретов",async()=>{
    const fetcher=fixtureFetch();const service=new MetrikaConnections(pool,config,fetcher);const attempt=await service.begin(owner,business);
    const results=await Promise.allSettled([service.redeem(owner,business,attempt.attemptId,"1234567"),service.redeem(owner,business,attempt.attemptId,"1234567")]);
    expect(results.filter(result=>result.status==="fulfilled")).toHaveLength(1);
    expect(fetcher.mock.calls.filter(([url])=>String(url).endsWith("/token"))).toHaveLength(1);
    await expect(service.confirm(other,business,attempt.attemptId,counter.id)).rejects.toMatchObject({status:409});
    await expect(service.confirm(owner,business,attempt.attemptId,999)).rejects.toMatchObject({status:409});
    const state=await service.confirm(owner,business,attempt.attemptId,counter.id);
    expect(state.connection).toMatchObject({counter_id:String(counter.id),status:"connected",expired:false});
    expect(JSON.stringify(state)).not.toContain(access);
    const stored=(await pool.query('SELECT tokens_envelope FROM metrika_connections WHERE business_id=$1',[business])).rows[0];
    expect(stored.tokens_envelope).toMatch(/^v1\./);
    expect(stored.tokens_envelope).not.toContain(access);
    await service.confirm(owner,business,attempt.attemptId,counter.id);
    const events=(await pool.query("SELECT * FROM audit_events WHERE owner_id=$1 AND kind='metrika_connected'",[owner])).rows;
    expect(events).toHaveLength(1);expect(JSON.stringify(events)).not.toContain(access);
  });
  it("повторно проверяет права и адрес перед подтверждением",async()=>{
    const fetcher=fixtureFetch();const service=new MetrikaConnections(pool,config,fetcher);const attempt=await service.begin(owner,business);
    await service.redeem(owner,business,attempt.attemptId,"1234567");
    fetcher.mockImplementation(async()=>Response.json({rows:1,counters:[{...counter,permission:"view"}]}));
    await expect(service.confirm(owner,business,attempt.attemptId,counter.id)).rejects.toMatchObject({status:409});
    fetcher.mockImplementation(async()=>Response.json({rows:1,counters:[counter]}));
    await pool.query("UPDATE businesses SET website='https://changed.example.test' WHERE id=$1",[business]);
    await expect(service.confirm(owner,business,attempt.attemptId,counter.id)).rejects.toMatchObject({status:409});
    await pool.query("UPDATE businesses SET website='https://salon.example.test' WHERE id=$1",[business]);
  });
  it("ошибка обмена не повторяет код и не сохраняет разрешение",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>{throw new Error("private provider failure");});
    const service=new MetrikaConnections(pool,config,fetcher);const attempt=await service.begin(owner,business);
    await expect(service.redeem(owner,business,attempt.attemptId,"1234567")).rejects.toThrow("Ответ Яндекса не получен");
    await expect(service.redeem(owner,business,attempt.attemptId,"1234567")).rejects.toMatchObject({status:409});
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await pool.query('SELECT tokens_envelope,verifier_envelope,state FROM metrika_connection_attempts WHERE business_id=$1',[business])).rows[0]).toMatchObject({tokens_envelope:null,verifier_envelope:null,state:"failed"});
  });
  it("потерянный доступ, истечение и отключение не выдают подключение за рабочее",async()=>{
    const service=new MetrikaConnections(pool,config,fixtureFetch());const attempt=await service.begin(owner,business);
    await service.redeem(owner,business,attempt.attemptId,"1234567");
    await pool.query("UPDATE metrika_connection_attempts SET token_expires_at=now()-interval '1 second' WHERE business_id=$1",[business]);
    await expect(service.confirm(owner,business,attempt.attemptId,counter.id)).rejects.toMatchObject({status:409});
    await pool.query("UPDATE metrika_connections SET token_expires_at=now()-interval '1 second' WHERE business_id=$1",[business]);
    expect((await service.state(owner,business)).connection?.expired).toBe(true);
    await expect(service.disconnect(other,business)).rejects.toMatchObject({status:404});
    const state=await service.disconnect(owner,business);
    expect(state.connection?.status).toBe("disconnected");expect(state.attempt).toBeNull();
    expect((await pool.query('SELECT tokens_envelope FROM metrika_connections WHERE business_id=$1',[business])).rows[0].tokens_envelope).toBeNull();
  });
  it("пустой список не означает подключение и не мешает начать заново",async()=>{
    const service=new MetrikaConnections(pool,config,fixtureFetch([]));const attempt=await service.begin(owner,business);
    expect((await service.redeem(owner,business,attempt.attemptId,"1234567")).counters).toEqual([]);
    await expect(service.confirm(owner,business,attempt.attemptId,counter.id)).rejects.toMatchObject({status:409});
    expect((await service.state(owner,business)).connection?.status).toBe("disconnected");
  });
});
