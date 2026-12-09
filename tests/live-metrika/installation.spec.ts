import { createHmac, randomUUID } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { test as base, expect } from "@playwright/test";
import { Pool } from "pg";

const output="work/screenshots";
const test=base.extend<{technicalBusiness:string}>({technicalBusiness:async({context},run)=>{
  const database=process.env.TEST_DATABASE_URL;
  if(!database||!new URL(database).pathname.endsWith("_test")||database===process.env.DATABASE_URL)throw new Error("Нужна отдельная тестовая база");
  const saved=JSON.parse(await readFile("work/metrika-live-context.json","utf8"));
  const pool=new Pool({connectionString:database,max:2});const token=randomUUID(),sessionId=randomUUID();
  try {
    const business=await pool.query("SELECT 1 FROM businesses b JOIN metrika_connections c ON c.business_id=b.id AND c.owner_id=b.owner_id WHERE b.id=$1 AND b.owner_id=$2 AND b.name='Техническая проверка Штурмана' AND b.website='http://127.0.0.1' AND c.status='connected'",[saved.businessId,saved.owner]);
    if(business.rowCount!==1)throw new Error("Нужно настоящее подключение технического счётчика в тестовой базе");
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',[sessionId,token,saved.owner]);
    const signature=createHmac("sha256","browser-fixture-secret-not-production-0000000").update(token).digest("base64");
    await context.addCookies([{name:"better-auth.session_token",value:encodeURIComponent(`${token}.${signature}`),url:"http://127.0.0.1:3111",httpOnly:true,sameSite:"Lax"}]);
    await run(saved.businessId);
  }finally{await pool.query('DELETE FROM "session" WHERE id=$1',[sessionId]);await pool.end();}
}});

test("Код настоящей Метрики читается и копируется без исполнения в кабинете",async({page,context,technicalBusiness})=>{
  expect(technicalBusiness).toBeTruthy();
  await context.grantPermissions(["clipboard-read","clipboard-write"]);
  await page.goto("/dashboard/connections");
  const installation=page.getByRole("region",{name:"Установка кода аналитики",exact:true});
  const response=page.waitForResponse(r=>r.url().includes("/api/analytics/installation?")&&r.request().method()==="GET");
  await installation.getByRole("button",{name:"Получить код установки",exact:true}).click();
  expect((await response).status()).toBe(200);
  const code=installation.getByLabel("Код счётчика",{exact:true});
  await expect(code).toBeVisible();
  const intent=JSON.parse(await readFile("work/metrika-management-intent.json","utf8"));
  const value=await code.inputValue();expect(value).toContain(String(intent.counterId));expect(value.length).toBeGreaterThan(100);
  await expect(installation).toContainText("Установка на сайте ещё не проверена.");
  expect(await page.locator('script[src*="metrika"]').count()).toBe(0);
  expect(await page.evaluate(()=>"ym" in window)).toBe(false);
  await installation.getByRole("button",{name:"Скопировать код",exact:true}).click();
  await expect(installation.getByRole("status")).toHaveText("Код скопирован.");
  expect((await page.evaluate(()=>navigator.clipboard.readText())).replace(/\r\n/g,"\n")).toBe(value.replace(/\r\n/g,"\n"));
  await mkdir(output,{recursive:true});
  await page.setViewportSize({width:1280,height:1000});
  await installation.screenshot({path:`${output}/shturman-installation-desktop.png`});
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await installation.screenshot({path:`${output}/shturman-installation-mobile.png`});
});

test("Ошибка повторного чтения убирает прежний код",async({page,technicalBusiness})=>{
  expect(technicalBusiness).toBeTruthy();await page.goto("/dashboard/connections");
  const installation=page.getByRole("region",{name:"Установка кода аналитики",exact:true});
  await installation.getByRole("button",{name:"Получить код установки",exact:true}).click();
  await expect(installation.getByLabel("Код счётчика",{exact:true})).toBeVisible();
  // Deliberate loss of transport after a real successful read; no fake successful API response.
  await page.route("**/api/analytics/installation?*",route=>route.abort("failed"));
  await installation.getByRole("button",{name:"Получить свежий код",exact:true}).click();
  await expect(installation.getByLabel("Код счётчика",{exact:true})).toHaveCount(0);
  await expect(installation.getByRole("status")).not.toBeEmpty();
  await expect(installation.getByRole("button",{name:"Получить код установки",exact:true})).toBeEnabled();
});


test("Настоящие операции видны только владельцу, повтор HTTP-команды не создаёт цель",async({page,context,technicalBusiness})=>{
  const before=await page.request.get(`/api/analytics/setup?businessId=${technicalBusiness}`);
  expect(before.status()).toBe(200);expect(before.headers()["cache-control"]).toBe("no-store");
  const data=await before.json();
  const operation=data.operations.find((item:{kind:string;state:string})=>item.kind==="check_goal"&&item.state==="verified");
  expect(operation).toBeTruthy();
  const repeat=await page.request.post("/api/analytics/setup",{headers:{origin:"http://127.0.0.1:3111"},data:{businessId:technicalBusiness,operation:{id:operation.id,sourceId:operation.sourceId,kind:operation.kind}}});
  expect(repeat.status()).toBe(200);expect(await repeat.json()).toMatchObject({id:operation.id,state:"verified",providerId:operation.providerId});
  const serialized=JSON.stringify(data);
  for(const privateField of ["accessToken","tokens_envelope","claimToken","source_token_hash","request_input"])expect(serialized).not.toContain(privateField);
  const foreignId=randomUUID();
  const foreign=await page.request.post("/api/analytics/setup",{headers:{origin:"http://127.0.0.1:3111"},data:{businessId:foreignId,operation:{id:randomUUID(),sourceId:operation.sourceId,kind:"check_goal"}}});
  expect(foreign.status()).toBe(404);
  await context.clearCookies();
  expect((await page.request.get(`/api/analytics/setup?businessId=${technicalBusiness}`)).status()).toBe(401);
});
