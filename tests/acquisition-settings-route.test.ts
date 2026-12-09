import { createHmac,randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll,beforeAll,expect,it,vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { createBusiness } from "../src/server/businesses/store";

const app="http://127.0.0.1:3100",secret="acquisition-route-fixture-not-production-0000",token=randomUUID(),owners:string[]=[];
const cookie=`better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256",secret).update(token).digest("base64")}`)}`;
let pool:Pool,applicationPool:Pool,business:string,foreign:string,handlers:typeof import("../src/app/api/businesses/[id]/acquisition-settings/route");
beforeAll(async()=>{
  const url=process.env.TEST_DATABASE_URL;if(!url||!new URL(url).pathname.endsWith("_test")||url===process.env.DATABASE_URL)throw Error("Separate database required");
  pool=new Pool({connectionString:url,max:3});await migrate(pool,process.env.AUTH_SECRET??"");
  vi.stubEnv("DATABASE_URL",url);vi.stubEnv("APP_URL",app);vi.stubEnv("AUTH_SECRET",secret);vi.stubEnv("YANDEX_LOGIN_CLIENT_ID","fixture");vi.stubEnv("YANDEX_LOGIN_CLIENT_SECRET","fixture");
  handlers=await import("../src/app/api/businesses/[id]/acquisition-settings/route");applicationPool=(await import("../src/server/db")).getPool();
  for(let n=0;n<2;n++){
    const owner=randomUUID(),id=randomUUID();owners.push(owner);
    await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Fixture\',$2,false,now(),now())',[owner,`${owner}@example.test`]);
    await createBusiness(pool,owner,{id,name:"Салон",services:"Маникюр",city:"Город",website:"https://example.test",offer:"Удобная запись"});
    if(n===0){business=id;await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',[randomUUID(),token,owner]);}else foreign=id;
  }
},120000);
afterAll(async()=>{try{await pool?.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[owners]);}finally{await pool?.end();await applicationPool?.end();delete(globalThis as typeof globalThis&{shturmanPool?:Pool}).shturmanPool;vi.unstubAllEnvs();}});
function request(method="GET",body?:unknown,auth=true,origin=app){return new Request(`${app}/api/businesses/${business}/acquisition-settings`,{method,headers:{...(auth?{Cookie:cookie}:{}),...(method==="POST"?{Origin:origin,"Content-Type":"application/json"}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});}
const context=(id=business)=>({params:Promise.resolve({id})});
it("нет настоящей сессии — нет доступа",async()=>{expect((await handlers.GET(request("GET",undefined,false),context())).status).toBe(401);});
it("чужой бизнес закрыт для чтения и записи",async()=>{
  expect((await handlers.GET(request(),context(foreign))).status).toBe(404);
  expect((await handlers.POST(request("POST",{operationId:randomUUID(),expectedRevision:0,amountRubles:"1000"}),context(foreign))).status).toBe(404);
});
it("чужой origin не пишет",async()=>{expect((await handlers.POST(request("POST",{operationId:randomUUID(),expectedRevision:0,amountRubles:"1000"},true,"https://foreign.test"),context())).status).toBe(403);});
it("слишком большое тело и лишние поля отвергаются",async()=>{
  expect((await handlers.POST(request("POST",{value:"x".repeat(17000)}),context())).status).toBe(413);
  expect((await handlers.POST(request("POST",{operationId:randomUUID(),expectedRevision:0,amountRubles:"1000",canSpend:true}),context())).status).toBe(400);
});
it("сохраняет, повторяет без второй записи и читает без кэша",async()=>{
  const command={operationId:randomUUID(),expectedRevision:0,amountRubles:"1500,50"};
  const saved=await handlers.POST(request("POST",command),context());expect(saved.status).toBe(200);expect(saved.headers.get("Cache-Control")).toBe("no-store");
  const body=await saved.json();expect(body.current).toMatchObject({businessId:business,revision:1,amountRubles:"1500.50"});
  const repeated=await handlers.POST(request("POST",command),context());expect(await repeated.json()).toEqual(body);
  const read=await handlers.GET(request(),context());expect(read.status).toBe(200);expect(read.headers.get("Cache-Control")).toBe("no-store");expect(await read.json()).toEqual(body.current);
  expect((await pool.query("SELECT count(*) FROM business_acquisition_setting_versions WHERE business_id=$1",[business])).rows[0].count).toBe("1");
});
