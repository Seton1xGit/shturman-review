import { randomBytes, randomUUID } from "node:crypto";
import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { encryptToken } from "../src/server/auth/token-crypto";
import { migrate } from "../src/server/migrations";
import { MetrikaConnections } from "../src/server/connections/metrika";

const owner=randomUUID(),other=randomUUID(),business=randomUUID(),connection=randomUUID();
const config={clientId:"fixture-app",clientSecret:"fixture-secret",encryptionKey:randomBytes(32).toString("base64")};
const access="fixture-private-installation-access";
const code='<script>ym(41,"init",{});</script>';
const counter={id:41,name:"Салон",status:"Active",permission:"own",site2:{site:"salon.example.test"},time_zone_name:"Europe/Moscow",code};
const envelope=encryptToken(JSON.stringify({accessToken:access,expiresIn:3600}),`${owner}:metrika:${business}:tokens:${connection}`,config.encryptionKey);
let pool:Pool;
beforeAll(async()=>{
  const connectionString=process.env.TEST_DATABASE_URL;
  if(!connectionString || !new URL(connectionString).pathname.endsWith("_test") || connectionString===process.env.DATABASE_URL) throw new Error("Нужна отдельная тестовая база");
  pool=new Pool({connectionString,max:3});await migrate(pool,process.env.AUTH_SECRET??"");
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Installation A\',$2,false,now(),now()),($3,\'Installation B\',$4,false,now(),now())',[owner,`${owner}@example.test`,other,`${other}@example.test`]);
  await pool.query("INSERT INTO businesses(id,owner_id,name,services,city,website,offer) VALUES($1,$2,'Салон','Маникюр','Город','https://salon.example.test','Уход')",[business,owner]);
},60000);
beforeEach(async()=>{
  await pool.query("UPDATE businesses SET website='https://salon.example.test' WHERE id=$1",[business]);
  await pool.query("INSERT INTO metrika_connections(business_id,owner_id,id,counter_id,counter_name,site,time_zone_name,permission,status,tokens_envelope,token_expires_at,verified_at) VALUES($1,$2,$3,41,'Салон','salon.example.test','Europe/Moscow','own','connected',$4,now()+interval '1 hour',now()) ON CONFLICT(business_id) DO UPDATE SET id=excluded.id,status='connected',tokens_envelope=excluded.tokens_envelope,token_expires_at=excluded.token_expires_at",[business,owner,connection,envelope]);
});
afterAll(async()=>{if(pool){await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[[owner,other]]);await pool.end();}});

describe("Выдача кода только владельцу действующего подключения",()=>{
  it("возвращает код и явное отсутствие проверки установки, без разрешения доступа",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({counter}));
    const result=await new MetrikaConnections(pool,config,fetcher).installation(owner,business);
    expect(result).toMatchObject({connectionId:connection,counterId:41,site:"salon.example.test",timeZone:"Europe/Moscow",code,installationVerified:false});
    expect(Number.isFinite(Date.parse(result.checkedAt))).toBe(true);
    expect(JSON.stringify(result)).not.toContain(access);expect(JSON.stringify(result)).not.toContain(envelope);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("чужой владелец и неизвестный бизнес не обращаются к площадке",async()=>{
    const fetcher=vi.fn<typeof fetch>();const service=new MetrikaConnections(pool,config,fetcher);
    await expect(service.installation(other,business)).rejects.toMatchObject({status:409});
    await expect(service.installation(owner,randomUUID())).rejects.toMatchObject({status:409});
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("без настроек и с истёкшим разрешением чтение не выполняется",async()=>{
    const fetcher=vi.fn<typeof fetch>();
    await expect(new MetrikaConnections(pool,null,fetcher).installation(owner,business)).rejects.toMatchObject({status:503});
    await pool.query("UPDATE metrika_connections SET token_expires_at=now()-interval '1 second' WHERE business_id=$1",[business]);
    await expect(new MetrikaConnections(pool,config,fetcher).installation(owner,business)).rejects.toMatchObject({status:409});
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([{site2:{site:"other.example.test"}},{time_zone_name:"Invalid/Zone"}])("не выдаёт неподходящую настройку: %j",async change=>{
    await expect(new MetrikaConnections(pool,config,async()=>Response.json({counter:{...counter,...change}})).installation(owner,business)).rejects.toMatchObject({status:409});
  });
  it.each(["disconnect","expiry","website","reconnect"])("изменение подключения во время ответа: %s",async change=>{
    const fetcher=vi.fn<typeof fetch>(async()=>{
      if(change==="disconnect") await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1",[business]);
      if(change==="expiry") await pool.query("UPDATE metrika_connections SET token_expires_at=now()-interval '1 second' WHERE business_id=$1",[business]);
      if(change==="website") await pool.query("UPDATE businesses SET website='https://other.example.test' WHERE id=$1",[business]);
      if(change==="reconnect") await pool.query("UPDATE metrika_connections SET id=$2 WHERE business_id=$1",[business,randomUUID()]);
      return Response.json({counter});
    });
    await expect(new MetrikaConnections(pool,config,fetcher).installation(owner,business)).rejects.toMatchObject({status:409});
  });
  it("подмена привязки шифрованного разрешения не отправляет его площадке",async()=>{
    const wrong=encryptToken(JSON.stringify({accessToken:access}),`${other}:metrika:${business}:tokens:${connection}`,config.encryptionKey);
    await pool.query('UPDATE metrika_connections SET id=$2,tokens_envelope=$3 WHERE business_id=$1',[business,connection,wrong]);
    const fetcher=vi.fn<typeof fetch>();
    await expect(new MetrikaConnections(pool,config,fetcher).installation(owner,business)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
