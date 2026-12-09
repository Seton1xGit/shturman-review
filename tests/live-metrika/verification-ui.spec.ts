import {createHmac,randomUUID} from "node:crypto";
import {readFile,writeFile,mkdir} from "node:fs/promises";
import {Pool} from "pg";
import {test,expect} from "@playwright/test";
test("Сохранённая проверка установки доступна из кабинета и переживает потерю ответа",async({page,context})=>{
 const database=process.env.TEST_DATABASE_URL;if(!database||!new URL(database).pathname.endsWith("_test")||database===process.env.DATABASE_URL)throw Error("Только отдельная тестовая база");
 const saved=JSON.parse(await readFile("work/metrika-ui-context.json","utf8")),previousHelper=JSON.parse(await readFile("work/verification-live-check.json","utf8"));
 const pool=new Pool({connectionString:database,max:2}),sessionId=randomUUID(),token=randomUUID();
 try{
  expect((await pool.query("SELECT 1 FROM businesses b JOIN metrika_connections c ON c.business_id=b.id AND c.owner_id=b.owner_id WHERE b.id=$1 AND b.owner_id=$2 AND b.website='http://127.0.0.2' AND b.name='Технический сайт создания аналитики' AND c.counter_id=114304837 AND c.status='connected'",[saved.businessId,saved.owner])).rowCount).toBe(1);
  const latest=(await pool.query("SELECT id FROM analytics_verifications WHERE business_id=$1 AND owner_id=$2 ORDER BY created_at DESC,id DESC LIMIT 1",[saved.businessId,saved.owner])).rows[0];
  // Only prepare the earlier helper's technical fixture once; retain every historical check.
  if(latest?.id===previousHelper.id){await pool.query("UPDATE businesses SET website='http://127.0.0.2/?fixture=verification' WHERE id=$1 AND owner_id=$2",[saved.businessId,saved.owner]);await pool.query("UPDATE businesses SET website='http://127.0.0.2' WHERE id=$1 AND owner_id=$2",[saved.businessId,saved.owner]);}
  await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',[sessionId,token,saved.owner]);
  const signature=createHmac("sha256","browser-fixture-secret-not-production-0000000").update(token).digest("base64");await context.addCookies([{name:"better-auth.session_token",value:encodeURIComponent(`${token}.${signature}`),url:"http://127.0.0.1:3111",httpOnly:true,sameSite:"Lax"}]);
  let begins=0,lostResponse=false;
  await page.route("**/api/analytics/verification",async route=>{if(route.request().method()!=="POST"||route.request().postDataJSON().action!=="begin"||route.request().postDataJSON().businessId!==saved.businessId){await route.continue();return;}begins++;const actual=await route.fetch();expect(actual.status()).toBe(200);expect(await actual.json()).toMatchObject({verification:{state:"waiting",counterId:114304837}});lostResponse=true;await route.abort("failed");});
  await page.goto("/dashboard/connections");const panel=page.getByRole("region",{name:"Проверка установки аналитики",exact:true});await expect(panel).toBeVisible();
  const initial=await (await page.request.get(`/api/analytics/verification?businessId=${saved.businessId}`)).json();
  if(!initial.verification||["stale","expired"].includes(initial.verification.state)){
   await panel.getByRole("button",{name:"Начать проверку установки",exact:true}).click();await expect(panel.getByRole("status")).toContainText("Проверка не завершилась");expect(lostResponse).toBe(true);expect(begins).toBe(1);await page.reload();
  }
  await expect(panel.getByLabel("Код проверки установки",{exact:true})).toBeVisible();
  const before=await (await page.request.get(`/api/analytics/verification?businessId=${saved.businessId}`)).json();expect(before.verification).toMatchObject({state:"waiting",counterId:114304837});
  const value=await panel.getByLabel("Код проверки установки",{exact:true}).inputValue();expect(value).toBe(before.verification.code);expect(value).toContain(before.verification.id);expect(value).not.toContain("shturman_lead_");
  await expect(panel.getByRole("link",{name:"Открыть сайт для проверки",exact:true})).toHaveAttribute("href",before.verification.entryUrl);
  expect(new URL(before.verification.entryUrl).hostname).toBe("127.0.0.2");
  const checked=page.waitForResponse(response=>response.url().endsWith("/api/analytics/verification")&&response.request().method()==="POST"&&response.request().postDataJSON().action==="check");await panel.getByRole("button",{name:"Проверить результат в Метрике",exact:true}).click();const actual=await checked;expect(actual.status()).toBe(200);const checkedBody=await actual.json();expect(checkedBody.verification).toMatchObject({id:before.verification.id,state:"waiting",errorCode:null,result:{totals:{visits:0,goalReaches:0},quality:{reliable:true}}});
  await expect(panel.getByText("Событие по этой ссылке пока не обнаружено.",{exact:false})).toBeVisible();
  await context.grantPermissions(["clipboard-read","clipboard-write"]);await panel.getByRole("button",{name:"Скопировать код проверки",exact:true}).click();expect((await page.evaluate(()=>navigator.clipboard.readText())).replaceAll("\r\n","\n")).toBe(value.replaceAll("\r\n","\n"));
  expect(await page.locator('script[src*="metrika"]').count()).toBe(0);expect(await page.evaluate(()=>"ym" in window)).toBe(false);
  const output="work/screenshots";await mkdir(output,{recursive:true});await page.setViewportSize({width:1280,height:1000});await panel.screenshot({path:`${output}/shturman-verification-desktop.png`});await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);const fieldBox=await panel.getByLabel("Код проверки установки",{exact:true}).boundingBox(),panelBox=await panel.boundingBox();expect(fieldBox!.width).toBeGreaterThan(panelBox!.width*0.75);await panel.screenshot({path:`${output}/shturman-verification-mobile.png`});
  await page.reload();await expect(panel.getByLabel("Код проверки установки",{exact:true})).toHaveValue(value);expect(begins).toBe(lostResponse?1:0);expect((await (await page.request.get(`/api/analytics/verification?businessId=${saved.businessId}`)).json()).verification.id).toBe(before.verification.id);
  expect((await page.request.get(`/api/analytics/verification?businessId=${randomUUID()}`)).status()).toBe(404);expect((await page.request.post("/api/analytics/verification",{headers:{origin:"http://127.0.0.1:3111"},data:{businessId:saved.businessId,action:"check",verificationId:randomUUID()}})).status()).toBe(404);
  const other=JSON.parse(await readFile("work/metrika-live-context.json","utf8"));expect((await pool.query("SELECT 1 FROM businesses WHERE id=$1 AND owner_id<>$2",[other.businessId,saved.owner])).rowCount).toBe(1);expect((await page.request.get(`/api/analytics/verification?businessId=${other.businessId}`)).status()).toBe(404);expect((await page.request.post("/api/analytics/verification",{headers:{origin:"http://127.0.0.1:3111"},data:{businessId:other.businessId,action:"begin"}})).status()).toBe(404);
  await writeFile("work/verification-ui-result.json",JSON.stringify({id:before.verification.id,counterId:114304837,state:"waiting",lostResponse,begins,restoredWithoutDuplicate:true,fieldWidth:fieldBox?.width,panelWidth:panelBox?.width,eventSent:false,productionDatabaseUnchanged:true,usesTestSession:true}),{mode:0o600});
 }finally{await pool.query('DELETE FROM "session" WHERE id=$1',[sessionId]);await pool.end();}
});
