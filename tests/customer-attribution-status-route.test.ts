import { createHmac,randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll,beforeAll,expect,it,vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { projectionStatusFixture } from "./helpers/projection-status-fixture";
const app="http://127.0.0.1:3100",secret="attribution-route-fixture-not-production-0000000",token=randomUUID(),key=Buffer.alloc(32,32).toString("base64"),owners:string[]=[];
const cookie=`better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256",secret).update(token).digest("base64")}`)}`;
let pool:Pool,applicationPool:Pool,f:Awaited<ReturnType<typeof projectionStatusFixture>>,handlers:typeof import("../src/app/api/analytics/customer-attribution-status/route");
beforeAll(async()=>{
  const url=process.env.TEST_DATABASE_URL;if(!url||!new URL(url).pathname.endsWith("_test")||url===process.env.DATABASE_URL)throw Error("Separate database required");
  pool=new Pool({connectionString:url,max:3});await migrate(pool,process.env.AUTH_SECRET??"");
  vi.stubEnv("DATABASE_URL",url);vi.stubEnv("APP_URL",app);vi.stubEnv("AUTH_SECRET",secret);vi.stubEnv("TOKEN_ENCRYPTION_KEY",key);vi.stubEnv("YANDEX_LOGIN_CLIENT_ID","fixture");vi.stubEnv("YANDEX_LOGIN_CLIENT_SECRET","fixture");
  handlers=await import("../src/app/api/analytics/customer-attribution-status/route");applicationPool=(await import("../src/server/db")).getPool();
  f=await projectionStatusFixture(pool,owners,key);
  await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',[randomUUID(),token,f.owner]);
},120000);
afterAll(async()=>{try{await pool?.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[owners]);}finally{await pool?.end();await applicationPool?.end();delete(globalThis as typeof globalThis&{shturmanPool?:Pool}).shturmanPool;vi.unstubAllEnvs();}});
function request(auth=true,changes:Record<string,string>={},extra=""){
  return new Request(`${app}/api/analytics/customer-attribution-status?${new URLSearchParams({businessId:f.business,personId:f.personId,testMode:"false",...changes})}${extra}`,{headers:auth?{Cookie:cookie}:{}});
}
it("требует подписанную сессию",async()=>{expect((await handlers.GET(request(false))).status).toBe(401);});
it("закрывает чужие бизнес, человека и режим",async()=>{
  const cases:Record<string,string>[]=[{businessId:randomUUID()},{personId:randomUUID()},{testMode:"true"}];
  for(const changes of cases)expect((await handlers.GET(request(true,changes))).status).toBe(404);
});
it("отвергает дубли и произвольное подтверждение из браузера",async()=>{
  expect((await handlers.GET(request(true,{},"&confirmed=true"))).status).toBe(400);
  expect((await handlers.GET(request(true,{},`&personId=${f.personId}`))).status).toBe(400);
});
it("читает настоящее ожидание без кэша и без создания задач",async()=>{
  const before=(await pool.query("SELECT count(*) FROM jobs WHERE owner_id=$1",[f.owner])).rows;
  const result=await handlers.GET(request());expect(result.status).toBe(200);expect(result.headers.get("Cache-Control")).toContain("no-store");
  expect(await result.json()).toEqual({businessId:f.business,personId:f.personId,testMode:false,state:"waiting",confirmed:false,verifiedAt:null});
  expect((await pool.query("SELECT count(*) FROM jobs WHERE owner_id=$1",[f.owner])).rows).toEqual(before);
});
