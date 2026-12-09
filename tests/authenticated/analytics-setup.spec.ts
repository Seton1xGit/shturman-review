import { createHmac, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { Pool } from "pg";

test("Настройка аналитики защищена входом, источником запроса и строгими параметрами",async({page,context})=>{
  const database=process.env.TEST_DATABASE_URL;
  if(!database||!new URL(database).pathname.endsWith("_test")||database===process.env.DATABASE_URL)throw new Error("Только отдельная тестовая база");
  const pool=new Pool({connectionString:database,max:2}),owner=randomUUID(),token=randomUUID();
  try{
    await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Setup API fixture\',$2,false,now(),now())',[owner,`${owner}@example.test`]);
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',[randomUUID(),token,owner]);
    const signature=createHmac("sha256","browser-fixture-secret-not-production-0000000").update(token).digest("base64");
    await context.addCookies([{name:"better-auth.session_token",value:encodeURIComponent(`${token}.${signature}`),url:"http://127.0.0.1:3100",httpOnly:true,sameSite:"Lax"}]);
    const businessId=randomUUID(),operation={id:randomUUID(),sourceId:randomUUID(),kind:"lead_goal"};
    const unavailable=await page.request.get(`/api/analytics/setup?businessId=${businessId}`);
    expect(unavailable.status()).toBe(503);expect(unavailable.headers()["cache-control"]).toBe("no-store");expect(await unavailable.json()).toEqual({message:"Подключение Метрики ещё не настроено"});
    expect((await page.request.get("/api/analytics/setup?businessId=invalid")).status()).toBe(400);
    expect((await page.request.post("/api/analytics/setup",{headers:{origin:"https://foreign.example.test"},data:{businessId,operation}})).status()).toBe(403);
    expect((await page.request.post("/api/analytics/setup",{headers:{origin:"http://127.0.0.1:3100"},data:{businessId,operation:{...operation,accessToken:"client-must-not-supply-a-token"}}})).status()).toBe(400);
    await context.clearCookies();
    expect((await page.request.get(`/api/analytics/setup?businessId=${businessId}`)).status()).toBe(401);
    expect((await page.request.post("/api/analytics/setup",{headers:{origin:"http://127.0.0.1:3100"},data:{businessId,operation}})).status()).toBe(401);
  }finally{await pool.query('DELETE FROM "user" WHERE id=$1',[owner]);await pool.end();}
});
