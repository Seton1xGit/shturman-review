import {createHmac,randomUUID} from "node:crypto";
import {Pool} from "pg";
import {test,expect} from "@playwright/test";
test("Проверка установки защищена входом, источником и строгими параметрами",async({page,context})=>{
 const database=process.env.TEST_DATABASE_URL;if(!database||!new URL(database).pathname.endsWith("_test")||database===process.env.DATABASE_URL)throw Error("Только отдельная тестовая база");
 const pool=new Pool({connectionString:database,max:2}),owner=randomUUID(),token=randomUUID(),businessId=randomUUID();
 try{
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Verification API fixture\',$2,false,now(),now())',[owner,`${owner}@example.test`]);
  await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',[randomUUID(),token,owner]);
  const signature=createHmac("sha256","browser-fixture-secret-not-production-0000000").update(token).digest("base64");
  await context.addCookies([{name:"better-auth.session_token",value:encodeURIComponent(`${token}.${signature}`),url:"http://127.0.0.1:3100",httpOnly:true,sameSite:"Lax"}]);
  const unavailable=await page.request.get(`/api/analytics/verification?businessId=${businessId}`);expect(unavailable.status()).toBe(503);expect(unavailable.headers()["cache-control"]).toBe("no-store");
  expect((await page.request.get("/api/analytics/verification?businessId=broken")).status()).toBe(400);
  expect((await page.request.post("/api/analytics/verification",{headers:{origin:"https://foreign.example.test"},data:{businessId,action:"begin"}})).status()).toBe(403);
  for(const data of [{businessId,action:"begin",accessToken:"client-must-not-supply-a-token"},{businessId,action:"check"},{businessId,action:"check",verificationId:"broken"},{businessId,action:"unknown"}])expect((await page.request.post("/api/analytics/verification",{headers:{origin:"http://127.0.0.1:3100"},data})).status()).toBe(400);
  await context.clearCookies();expect((await page.request.get(`/api/analytics/verification?businessId=${businessId}`)).status()).toBe(401);expect((await page.request.post("/api/analytics/verification",{headers:{origin:"http://127.0.0.1:3100"},data:{businessId,action:"begin"}})).status()).toBe(401);
 }finally{await pool.query('DELETE FROM "user" WHERE id=$1',[owner]);await pool.end();}
});
